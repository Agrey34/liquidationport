import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Inject,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { CACHE_SERVICE, ICacheService } from '../../common/cache/cache.interface';
import { CreateOrderDto } from './dto/create-order.dto';
import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { AuthenticatedUser } from '../../types/authenticated-request.interface';
import { assertValidOrderTransition } from './order-state-machine';
import { computeShippingCost } from '../shipping-methods/shipping-pricing.util';
import { roundMoney, PLATFORM_CURRENCY } from '../../common/utils/money.util';
import { computeOrderFinancials } from './order-financial.util';
import { extractAddressInfo } from './tax.util';
import {
  CustomerEmailDeliveryInfo,
  EmailDeliveryInfo,
  EmailService,
  buildEmailIdempotencyKey,
  calculateNextRetryAt,
  mapOutboxEventToEmailDeliveryInfo,
  toCustomerEmailDeliveryInfo,
} from '../email/email.service';
import {
  generateUniqueOrderNumber,
  normalizeOrderNumberQuery,
} from './order-number.util';

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(CACHE_SERVICE) private readonly cacheService?: ICacheService,
    @Optional() private readonly emailService?: EmailService,
  ) {}

  private getMaxEmailAttempts(): number {
    const raw = Number(process.env.EMAIL_MAX_RETRY_ATTEMPTS);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 3;
  }

  private getCustomerResendCooldownMs(): number {
    const raw = Number(process.env.EMAIL_CUSTOMER_RESEND_COOLDOWN_MS);
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 15000;
  }

  /**
   * Retries an operation when transient database connectivity or transaction pooler contention
   * occurs (P1000, P1001, P1002, P1008, P1017, P2028).
   */
  private async executeWithTransientRetry<T>(
    operation: () => Promise<T>,
    maxRetries = 3,
  ): Promise<T> {
    let attempts = 0;
    while (true) {
      try {
        return await operation();
      } catch (error: unknown) {
        attempts++;
        const code =
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined;

        const isTransient =
          typeof code === 'string' &&
          ['P1000', 'P1001', 'P1002', 'P1008', 'P1017', 'P2028'].includes(code);

        if (!isTransient || attempts > maxRetries) {
          throw error;
        }

        const delayMs = attempts * 400 + Math.floor(Math.random() * 150);
        this.logger.warn(
          `[OrdersService] Transient DB error (${code}) during order operation. Retrying (${attempts}/${maxRetries}) in ${delayMs}ms...`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Creates a new order using a secure Prisma transaction.
   * Validates stock availability, snapshots prices, reserves inventory,
   * logs inventory movements, emits an outbox event, and enforces idempotency.
   */
  async createOrder(
    userId: string | null,
    createOrderDto: CreateOrderDto,
    idempotencyKey?: string,
  ) {
    const { items } = createOrderDto;

    if (!items || items.length === 0) {
      throw new BadRequestException('Order must contain at least one item');
    }

    return this.executeWithTransientRetry(async () => {
      // 0. Idempotency Check: if key provided and valid, return cached response
      if (idempotencyKey && this.prisma.idempotencyKey?.findUnique) {
        const cachedKey = await this.prisma.idempotencyKey.findUnique({
          where: { key: idempotencyKey },
        });
        if (cachedKey && cachedKey.expiresAt > new Date()) {
          this.logger.log(`Returning idempotent response for key: ${idempotencyKey}`);
          return cachedKey.responseBody;
        }
      }

      // Extract all candidate IDs requested (could be variant IDs or product IDs)
      const candidateIds = items.map((item) => item.variantId);

      // Execute the transaction with generous timeouts for remote database poolers
      return this.prisma.$transaction(async (tx) => {
      // 1. Fetch variants supporting both direct variant ID or parent product ID
      const variants = await tx.productVariant.findMany({
        where: {
          OR: [
            { id: { in: candidateIds } },
            { productId: { in: candidateIds } },
          ],
        },
        include: { 
          inventory: true,
          product: { select: { id: true, name: true, categoryId: true, stock: true } },
        },
      });

      // Map each cart item to a resolved variant
      const resolvedItems: Array<{ item: (typeof items)[0]; variant: (typeof variants)[0] }> = [];
      const missingIds: string[] = [];

      for (const item of items) {
        const variant = variants.find(
          (v) => v.id === item.variantId || v.productId === item.variantId,
        );
        if (!variant) {
          missingIds.push(item.variantId);
        } else {
          resolvedItems.push({ item, variant });
        }
      }

      if (missingIds.length > 0) {
        throw new NotFoundException(`Variants or items not found: ${missingIds.join(', ')}`);
      }

      let orderTotal = 0;
      const orderItemsData = [];

      // 2. Validate stock and prepare order items
      for (const { item, variant } of resolvedItems) {
        // Calculate available stock safely checking inventory record or variant.stock
        const availableStock = variant.inventory
          ? (variant.inventory.quantity - variant.inventory.reserved)
          : variant.stock;

        if (availableStock < item.quantity) {
          throw new BadRequestException(
            `Insufficient stock for ${variant.product.name} (SKU: ${variant.sku}). Available: ${availableStock}, Requested: ${item.quantity}`
          );
        }

        // Calculate item total based on DB price (Snapshotting price)
        const itemTotal = Number(variant.price) * item.quantity;
        orderTotal += itemTotal;

        orderItemsData.push({
          variantId: variant.id,
          productName: variant.product.name,
          sku: variant.sku,
          quantity: item.quantity,
          price: variant.price, // SNAPSHOT the price here
        });

        // 3. Reserve the inventory and decrement variant stock
        if (variant.inventory) {
          await tx.inventory.update({
            where: { id: variant.inventory.id },
            data: {
              reserved: { increment: item.quantity },
            },
          });
        } else {
          await tx.inventory.create({
            data: {
              variantId: variant.id,
              quantity: variant.stock,
              reserved: item.quantity,
            },
          });
        }

        await tx.productVariant.update({
          where: { id: variant.id },
          data: {
            stock: { decrement: item.quantity },
          },
        });
      }

      // 3.5 Calculate server-side verified freight shipping fee
      let calculatedShippingCost = 0;
      let resolvedShippingMethodId: string | null = null;
      let resolvedShippingMethodName: string | null = null;

      if (createOrderDto.shippingMethodId) {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(createOrderDto.shippingMethodId);
        const sm = await tx.shippingMethod.findFirst({
          where: {
            ...(isUuid ? { id: createOrderDto.shippingMethodId } : { code: createOrderDto.shippingMethodId }),
            isActive: true,
          },
        });

        if (!sm) {
          throw new BadRequestException('Selected shipping method is not available');
        }

        resolvedShippingMethodId = sm.id;
        resolvedShippingMethodName = sm.name;

        // Server-side price snapshot — never trust a client-supplied shipping amount
        calculatedShippingCost = computeShippingCost(
          {
            pricingType: sm.pricingType,
            rate: Number(sm.rate),
            minCharge: sm.minCharge !== null ? Number(sm.minCharge) : null,
            maxCharge: sm.maxCharge !== null ? Number(sm.maxCharge) : null,
          },
          orderTotal,
        ).cost;
      }

      // 3.6 Authoritative Coupon Discount Calculation (Never trust frontend discount)
      let discountAmount = 0;
      let appliedCouponId: string | null = null;
      let appliedCouponCode: string | null = null;

      if (createOrderDto.couponCode?.trim()) {
        const rawCode = createOrderDto.couponCode.trim().toUpperCase();
        const coupon = await tx.coupon.findUnique({
          where: { code: rawCode },
          include: {
            products: { select: { productId: true } },
            categories: { select: { categoryId: true } },
            _count: { select: { usages: true } },
          },
        });

        if (!coupon) {
          throw new BadRequestException(`Coupon "${rawCode}" is invalid`);
        }

        if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
          throw new BadRequestException(`Coupon "${rawCode}" has expired`);
        }

        if (coupon.usageLimit && coupon._count.usages >= coupon.usageLimit) {
          throw new BadRequestException(`Coupon "${rawCode}" usage limit reached`);
        }

        if (userId) {
          const alreadyUsed = await tx.couponUsage.findUnique({
            where: {
              couponId_userId: {
                couponId: coupon.id,
                userId,
              },
            },
          });
          if (alreadyUsed) {
            throw new BadRequestException(`You have already used coupon "${rawCode}"`);
          }
        }

        const targetedProductIds = coupon.products.map((p) => p.productId);
        const targetedCategoryIds = coupon.categories.map((c) => c.categoryId);

        let eligibleSubtotal = 0;
        for (const item of items) {
          const variant = variants.find((v) => v.id === item.variantId);
          if (!variant) continue;

          let isEligible = false;
          if (coupon.scope === 'all_products') {
            isEligible = true;
          } else if (coupon.scope === 'selected_products') {
            isEligible = targetedProductIds.includes(variant.product.id);
          } else if (coupon.scope === 'selected_categories') {
            isEligible =
              variant.product.categoryId !== null && targetedCategoryIds.includes(variant.product.categoryId);
          }

          if (isEligible) {
            eligibleSubtotal += Number(variant.price) * item.quantity;
          }
        }

        if (eligibleSubtotal <= 0) {
          throw new BadRequestException(`Coupon "${rawCode}" is not applicable to any items in your order`);
        }

        if (coupon.type === 'percentage') {
          discountAmount = Math.round(((eligibleSubtotal * Number(coupon.discount)) / 100) * 100) / 100;
        } else {
          // Fixed discount capped at eligible items subtotal
          discountAmount = Math.min(Number(coupon.discount), eligibleSubtotal);
        }

        appliedCouponId = coupon.id;
        appliedCouponCode = coupon.code;

        // Record coupon usage
        if (userId) {
          await tx.couponUsage.create({
            data: {
              couponId: coupon.id,
              userId,
            },
          });
        }
      }

      const addressInfo = extractAddressInfo(createOrderDto.shippingAddress);
      const destinationCountry = createOrderDto.country || addressInfo.country;
      const destinationState = createOrderDto.state || addressInfo.state;

      const financials = computeOrderFinancials({
        items: resolvedItems.map(({ item, variant }) => ({
          unitPrice: Number(variant.price),
          quantity: item.quantity,
        })),
        shippingCost: calculatedShippingCost,
        discount: discountAmount,
        destinationCountry,
        destinationState,
      });

      const orderSubtotal = financials.subtotal;
      const orderFinalTotal = financials.total;

      // 3.8 Resolve customer identity and delivery information
      let customerEmail = createOrderDto.customerEmail?.trim() || null;
      let customerName = createOrderDto.customerName?.trim() || null;
      let customerPhone = createOrderDto.customerPhone?.trim() || null;
      let company = createOrderDto.company?.trim() || null;

      if (userId) {
        const dbUser = await tx.user.findUnique({
          where: { id: userId },
          select: { email: true, firstName: true, lastName: true, phone: true, companyName: true },
        });
        if (dbUser) {
          if (!customerEmail) customerEmail = dbUser.email;
          if (!customerName) {
            customerName = `${dbUser.firstName || ''} ${dbUser.lastName || ''}`.trim() || null;
          }
          if (!customerPhone) customerPhone = dbUser.phone || null;
          if (!company) company = dbUser.companyName || null;
        }
      }

      // 4. Create the Order with authoritative prices and customer snapshot.
      //    A short customer-facing order number (LP-XXXXXXXX) is generated server-side;
      //    the UUID primary key remains the internal identifier for all relations.
      const chosenPaymentMethod = createOrderDto.paymentMethod || 'wire_bank_transfer';
      const orderNumber = await generateUniqueOrderNumber(async (candidate) => {
        if (!tx.order?.findUnique) return false;
        const existing = await tx.order.findUnique({
          where: { orderNumber: candidate },
          select: { id: true },
        });
        return existing !== null;
      });
      const order = await tx.order.create({
        data: {
          orderNumber,
          userId: userId || null,
          customerEmail,
          customerName,
          customerPhone,
          company,
          shippingAddress: createOrderDto.shippingAddress || null,
          deliveryNotes: createOrderDto.deliveryNotes || null,
          subtotal: orderSubtotal,
          discount: discountAmount,
          couponCode: appliedCouponCode,
          couponId: appliedCouponId,
          shippingCost: calculatedShippingCost,
          shippingMethodId: resolvedShippingMethodId,
          shippingMethodName: resolvedShippingMethodName,
          tax: financials.tax,
          taxRate: financials.taxRate,
          taxName: financials.taxName,
          total: orderFinalTotal,
          currency: PLATFORM_CURRENCY,
          status: OrderStatus.pending,
          items: {
            create: orderItemsData,
          },
          payment: {
            create: {
              provider: chosenPaymentMethod,
              amount: orderFinalTotal,
              status: PaymentStatus.pending,
            },
          },
          statusHistory: {
            create: [
              {
                status: OrderStatus.pending,
                note: `Order placed via checkout (Payment Method: ${chosenPaymentMethod})`,
              }
            ]
          }
        },
        include: {
          items: true,
          payment: true,
        }
      });

      // 5. Record InventoryMovement audit for stock reservations
      if (tx.inventoryMovement?.create) {
        for (const { item, variant } of resolvedItems) {
          await tx.inventoryMovement.create({
            data: {
              variantId: variant.id,
              quantityChange: -item.quantity,
              type: 'RESERVATION',
              referenceType: 'order',
              referenceId: order.id,
              note: `Inventory reserved for order ${order.orderNumber} (${order.id})`,
              actorId: userId || null,
            },
          });
        }
      }

      // 6. Write outbox event for reliable notification and confirmation email delivery
      if (tx.outboxEvent?.create) {
        await tx.outboxEvent.create({
          data: {
            eventType: 'ORDER_CREATED',
            payload: {
              orderId: order.id,
              orderNumber: order.orderNumber,
              userId: userId || null,
              customerEmail,
              customerName,
              customerPhone,
              shippingAddress: createOrderDto.shippingAddress || null,
              shippingMethodName: resolvedShippingMethodName,
              shippingCost: calculatedShippingCost,
              subtotal: orderSubtotal,
              discount: discountAmount,
              tax: financials.tax,
              taxName: financials.taxName,
              currency: PLATFORM_CURRENCY,
              currencyCode: PLATFORM_CURRENCY,
              deliveryNotes: createOrderDto.deliveryNotes || null,
              paymentMethod: chosenPaymentMethod,
              total: Number(orderFinalTotal),
              emailType: 'ORDER_CONFIRMATION',
              emailStatus: 'PENDING',
              providerMessageId: null,
              lastError: null,
              nextRetryAt: null,
              deliveredAt: null,
              retryGeneration: 0,
            },
            status: 'pending',
          },
        });
      }

      // 7. Save Idempotency key if provided
      if (idempotencyKey && tx.idempotencyKey?.upsert) {
        const jsonOrder = JSON.parse(JSON.stringify(order)) as Prisma.InputJsonValue;
        await tx.idempotencyKey.upsert({
          where: { key: idempotencyKey },
          update: { responseBody: jsonOrder },
          create: {
            key: idempotencyKey,
            userId,
            responseBody: jsonOrder,
            statusCode: 201,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours TTL
          },
        });
      }

      this.logger.log(`Order ${order.orderNumber} (${order.id}) created successfully for user ${userId}`);

      if (this.cacheService) {
        try {
          if (this.cacheService.set) {
            await this.cacheService.set(`orders:public:${order.id}`, { ...order, user: null }, { ttlSeconds: 120 });
          }
          if (this.cacheService.del) {
            await this.cacheService.del('admin:orders:kpis');
          }
        } catch {
          // Non-blocking cache warm/invalidation
        }
      }

      return order;
      }, {
        maxWait: 30000,
        timeout: 60000,
      });
    });
  }

  async getUserOrders(userId: string) {
    const orders = await this.prisma.order.findMany({
      where: {
        userId,
        items: { some: {} },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        items: true,
        statusHistory: true,
        payment: true,
        shipment: true,
      }
    });

    return orders.filter((o) => !Array.isArray(o.items) || o.items.length > 0);
  }

  async getOrderById(id: string, userId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        items: true,
        statusHistory: { orderBy: { createdAt: 'desc' } },
        payment: true,
        shipment: true,
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            companyName: true,
            addresses: true,
          }
        }
      }
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    // Ensure the user can only fetch their own order, unless they are an admin
    if (order.userId !== userId) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    return order;
  }

  /**
   * Public order lookup for checkout/success screen.
   * If email is provided, verifies that email matches the order snapshot or user email.
   */
  async getOrderByIdPublic(id: string, email?: string) {
    const fetchOrder = async () => {
      const queryFn = () =>
        this.prisma.order.findUnique({
          where: { id },
          include: {
            items: true,
            payment: true,
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        });

      return this.prisma.withRetry ? this.prisma.withRetry(queryFn) : queryFn();
    };

    const order = this.cacheService
      ? await this.cacheService.getOrSet(`orders:public:${id}`, fetchOrder, { ttlSeconds: 120 })
      : await fetchOrder();

    if (!order) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    // Security check: if email is supplied, ensure it matches either customerEmail or user.email
    if (email && email.trim()) {
      const qEmail = email.trim().toLowerCase();
      const orderCustomerEmail = (order.customerEmail || '').toLowerCase();
      const orderUserEmail = (order.user?.email || '').toLowerCase();
      if (orderCustomerEmail && orderCustomerEmail !== qEmail && orderUserEmail !== qEmail) {
        throw new NotFoundException(`Order with ID ${id} not found`);
      }
    }

    const resolvedRecipientEmail = order.customerEmail || order.user?.email || 'Customer';
    const outboxEvent = await this.findOrderConfirmationOutboxEvent(order.id);
    const fullEmailInfo = mapOutboxEventToEmailDeliveryInfo(
      order.id,
      resolvedRecipientEmail,
      outboxEvent,
      this.getMaxEmailAttempts(),
    );

    return {
      id: order.id,
      orderNumber: order.orderNumber,
      customerEmail: resolvedRecipientEmail,
      customerName:
        order.customerName ||
        (order.user ? `${order.user.firstName || ''} ${order.user.lastName || ''}`.trim() : 'Customer'),
      customerPhone: order.customerPhone || null,
      company: order.company || null,
      shippingAddress: order.shippingAddress || null,
      shippingMethodName: order.shippingMethodName || null,
      shippingCost: Number(order.shippingCost || 0),
      subtotal: order.subtotal ? Number(order.subtotal) : Number(order.total),
      discount: order.discount ? Number(order.discount) : 0,
      tax: order.tax !== null && order.tax !== undefined ? Number(order.tax) : 0,
      taxRate: order.taxRate !== null && order.taxRate !== undefined ? Number(order.taxRate) : 0,
      taxName: order.taxName || 'Commercial Sales Tax',
      total: Number(order.total),
      currency: order.currency || PLATFORM_CURRENCY,
      currencyCode: PLATFORM_CURRENCY,
      status: order.status,
      paymentMethod: order.payment?.provider || 'Wire Bank transfer',
      paymentStatus: order.payment?.status || 'pending',
      orderDate: order.createdAt.toISOString(),
      deliveryNotes: order.deliveryNotes || null,
      emailDelivery: toCustomerEmailDeliveryInfo(fullEmailInfo),
      items: (order.items || []).map((it) => ({
        id: it.id,
        name: it.productName,
        sku: it.sku,
        quantity: it.quantity,
        price: Number(it.price),
      })),
    };
  }

  // ==========================================
  // ADMIN ORDER MANAGEMENT (PERFORMANCE-OPTIMIZED)
  // ==========================================

  async getAdminOrders(
    query: {
      search?: string;
      status?: string;
      paymentStatus?: string;
      sortBy?: string;
      sortDir?: 'asc' | 'desc';
      page?: number;
      limit?: number;
    },
    requestId?: string
  ) {
    const t0 = performance.now();
    const reqId = requestId || crypto.randomUUID().slice(0, 8);

    const {
      search,
      status,
      paymentStatus,
      sortBy = 'createdAt',
      sortDir = 'desc',
      page = 1,
      limit = 20,
    } = query;

    const safePage = Math.max(Number(page) || 1, 1);
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const skip = (safePage - 1) * safeLimit;

    // Construct typed Prisma Where Input (always require at least one order_item)
    const where: Prisma.OrderWhereInput = {
      items: { some: {} },
    };

    // 1. Search Query
    if (search && search.trim()) {
      const q = search.trim();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(q);
      const exactOrderNumber = normalizeOrderNumberQuery(q);
      
      if (isUuid) {
        where.id = q;
      } else if (exactOrderNumber) {
        // Exact short reference match (LP-7K4M9Q2D, lp-7k4m9q2d, #LP-..., or bare 7K4M9Q2D)
        where.orderNumber = exactOrderNumber;
      } else {
        where.OR = [
          { orderNumber: { contains: q, mode: 'insensitive' } },
          { customerEmail: { contains: q, mode: 'insensitive' } },
          { customerName: { contains: q, mode: 'insensitive' } },
          { user: { email: { contains: q, mode: 'insensitive' } } },
          { items: { some: { productName: { contains: q, mode: 'insensitive' } } } },
          { items: { some: { sku: { contains: q, mode: 'insensitive' } } } },
        ];
      }
    }

    // 2. Status Filter
    if (status && status !== 'all') {
      if (status === 'attention') {
        where.OR = [
          { payment: { status: PaymentStatus.failed } },
          { status: OrderStatus.pending, payment: { status: PaymentStatus.paid } },
        ];
      } else if (Object.values(OrderStatus).includes(status as OrderStatus)) {
        where.status = status as OrderStatus;
      }
    }

    // 3. Payment Status Filter
    if (paymentStatus && paymentStatus !== 'All' && paymentStatus !== 'all') {
      where.payment = { status: paymentStatus as PaymentStatus };
    }

    // Dynamic sorting with typed Prisma orderBy
    const sortDirection: Prisma.SortOrder = sortDir === 'asc' ? 'asc' : 'desc';
    let orderBy: Prisma.OrderOrderByWithRelationInput = { createdAt: sortDirection };
    if (sortBy === 'total') {
      orderBy = { total: sortDirection };
    } else if (sortBy === 'status') {
      orderBy = { status: sortDirection };
    } else if (sortBy === 'id') {
      orderBy = { id: sortDirection };
    }

    // Execute queries with controlled concurrency and cached KPIs
    const tDbStart = performance.now();
    const rawOrders = (await this.prisma.order.findMany({
      where,
      orderBy,
      skip,
      take: safeLimit,
      select: {
        id: true,
        orderNumber: true,
        subtotal: true,
        discount: true,
        tax: true,
        taxRate: true,
        taxName: true,
        total: true,
        currency: true,
        shippingCost: true,
        shippingMethodId: true,
        shippingMethodName: true,
        customerEmail: true,
        customerName: true,
        customerPhone: true,
        company: true,
        shippingAddress: true,
        deliveryNotes: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        items: {
          select: {
            id: true,
            productName: true,
            sku: true,
            quantity: true,
            price: true,
          }
        },
        statusHistory: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            note: true,
            createdAt: true,
          }
        },
        payment: {
          select: {
            status: true,
            provider: true,
          }
        },
        shipment: {
          select: {
            tracking: true,
          }
        },
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
            addresses: {
              take: 1,
              select: {
                addressLine: true,
                city: true,
                country: true,
                postalCode: true,
              }
            }
          }
        }
      }
    })).filter((o) => !Array.isArray(o.items) || o.items.length > 0);

    // 2. Filtered total count for pagination metadata (fast-path for page 1)
    let total: number;
    if (safePage === 1 && rawOrders.length < safeLimit && !skip) {
      total = rawOrders.length;
    } else {
      total = await this.prisma.order.count({ where });
    }

    // 3. Platform consolidated KPI metrics (live from DB so database deletions reflect immediately)
    const fetchKpis = async () => {
      const rows = await this.prisma.$queryRaw<Array<{
        totalOrders: number;
        pendingOrders: number;
        totalRevenue: number;
        attentionRequired: number;
      }>>`
        SELECT 
          COUNT(o.id)::int AS "totalOrders",
          COUNT(o.id) FILTER (WHERE o.status = 'pending')::int AS "pendingOrders",
          COALESCE(SUM(o.total) FILTER (WHERE o.status != 'cancelled'), 0)::float AS "totalRevenue",
          COUNT(o.id) FILTER (
            WHERE o.status = 'pending' 
            OR p.status = 'failed'
          )::int AS "attentionRequired"
        FROM "orders" o
        LEFT JOIN "payments" p ON p.order_id = o.id
        WHERE EXISTS (SELECT 1 FROM "order_items" oi WHERE oi.order_id = o.id);
      `;
      return rows?.[0] || {
        totalOrders: 0,
        pendingOrders: 0,
        totalRevenue: 0,
        attentionRequired: 0,
      };
    };

    const kpiData = await fetchKpis();

    const orderIds = rawOrders.map((o) => o.id);
    const outboxByOrderId = await this.findOrderConfirmationOutboxEventsMap(orderIds);
    const maxEmailAttempts = this.getMaxEmailAttempts();
    const dbDuration = performance.now() - tDbStart;

    // Map raw orders to comprehensive AppOrder format for the frontend
    const tMapStart = performance.now();
    const mappedOrders = rawOrders.map((order) => {
      const primaryAddress = order.user?.addresses?.[0];
      const addressString =
        order.shippingAddress ||
        (primaryAddress
          ? `${primaryAddress.addressLine}, ${primaryAddress.city}, ${primaryAddress.country} ${primaryAddress.postalCode || ''}`.trim()
          : 'Standard Commercial Delivery');

      const email = order.customerEmail || order.user?.email || 'Guest User';
      const customerName =
        order.customerName ||
        (order.user?.firstName
          ? `${order.user.firstName} ${order.user.lastName || ''}`.trim()
          : email.includes('@')
            ? email.split('@')[0].replace(/[._-]/g, ' ')
            : 'Customer');

      const items = (order.items || []).map((item, idx) => {
        const colorPalette = ['bg-blue-600', 'bg-emerald-600', 'bg-indigo-600', 'bg-purple-600', 'bg-amber-600'];
        return {
          id: item.id,
          name: item.productName,
          sku: item.sku,
          quantity: item.quantity,
          unitPrice: Number(item.price),
          imageColor: colorPalette[idx % colorPalette.length],
        };
      });

      const subtotal = order.subtotal !== null && order.subtotal !== undefined
        ? roundMoney(Number(order.subtotal))
        : roundMoney(items.reduce((acc, it) => acc + it.unitPrice * it.quantity, 0));
      const total = roundMoney(Number(order.total));
      const shipping = order.shippingCost !== null && order.shippingCost !== undefined
        ? roundMoney(Number(order.shippingCost))
        : 0;
      const tax = order.tax !== null && order.tax !== undefined
        ? roundMoney(Number(order.tax))
        : roundMoney(Math.max(0, total - subtotal - shipping));

      const activity = (order.statusHistory || []).map((sh) => ({
        action: `Status: ${sh.status}`,
        status: sh.status,
        timestamp: sh.createdAt instanceof Date ? sh.createdAt.toISOString() : new Date(sh.createdAt).toISOString(),
        actor: 'Admin / System',
        note: sh.note || undefined,
      }));

      // If no activity exists, provide initial order placement activity
      if (activity.length === 0) {
        activity.push({
          action: 'Order Placed',
          status: order.status,
          timestamp: order.createdAt instanceof Date ? order.createdAt.toISOString() : new Date(order.createdAt).toISOString(),
          actor: 'Customer',
          note: 'Created via platform checkout',
        });
      }

      const rawProvider = order.payment?.provider || 'wire_bank_transfer';
      const cleanPaymentMethod = rawProvider.replace(/_/g, ' ').toUpperCase();
      const outboxEvent = outboxByOrderId.get(order.id) || null;
      const emailDelivery = mapOutboxEventToEmailDeliveryInfo(
        order.id,
        email,
        outboxEvent,
        maxEmailAttempts,
      );

      return {
        id: order.id,
        orderNumber: order.orderNumber,
        customerName,
        customerEmail: email,
        customerPhone: order.customerPhone || order.user?.phone || null,
        shippingAddress: addressString,
        status: order.status,
        paymentStatus: (order.payment?.status || (order.status === 'paid' ? 'paid' : 'pending')) as string,
        paymentMethod: cleanPaymentMethod,
        createdAt: order.createdAt instanceof Date ? order.createdAt.toISOString() : new Date(order.createdAt).toISOString(),
        updatedAt: order.updatedAt instanceof Date ? order.updatedAt.toISOString() : new Date(order.updatedAt).toISOString(),
        items,
        subtotal,
        shipping,
        shippingMethod: order.shippingMethodName || undefined,
        tax,
        taxRate: order.taxRate !== null && order.taxRate !== undefined ? Number(order.taxRate) : 0,
        taxName: order.taxName || 'Commercial Sales Tax',
        total,
        currency: order.currency || PLATFORM_CURRENCY,
        currencyCode: PLATFORM_CURRENCY,
        trackingNumber: order.shipment?.tracking || undefined,
        activity,
        emailDelivery,
      };
    });
    const mapDuration = performance.now() - tMapStart;
    const totalDuration = performance.now() - t0;

    this.logger.log(
      `[OrdersPerformance] requestId=${reqId} total=${totalDuration.toFixed(1)}ms db=${dbDuration.toFixed(1)}ms mapping=${mapDuration.toFixed(1)}ms page=${safePage} limit=${safeLimit} returned=${mappedOrders.length} totalFiltered=${total}`
    );

    return {
      data: mappedOrders,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit) || 1,
      kpis: {
        totalOrders: kpiData.totalOrders || 0,
        pendingOrders: kpiData.pendingOrders || 0,
        totalRevenue: Number(kpiData.totalRevenue || 0),
        attentionRequired: kpiData.attentionRequired || 0,
      },
    };
  }

  async getOrderByIdAdmin(id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        items: true,
        statusHistory: { orderBy: { createdAt: 'desc' } },
        payment: true,
        shipment: true,
        user: {
          select: {
            id: true,
            email: true,
            addresses: true,
          }
        }
      }
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    const outboxEvent = await this.findOrderConfirmationOutboxEvent(order.id);
    const recipientEmail = order.customerEmail || order.user?.email || 'Guest User';
    const emailDelivery = mapOutboxEventToEmailDeliveryInfo(
      order.id,
      recipientEmail,
      outboxEvent,
      this.getMaxEmailAttempts(),
    );

    return {
      ...order,
      emailDelivery,
    };
  }

  async updateOrderStatus(
    id: string,
    status: OrderStatus,
    note?: string,
    adminUser?: Partial<Pick<AuthenticatedUser, 'id' | 'email' | 'role'>>,
  ) {
    const existingOrder = await this.prisma.order.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!existingOrder) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    // Guard: enforce the order state machine before touching the DB
    assertValidOrderTransition(existingOrder.status, status);

    return this.prisma.$transaction(async (tx) => {
      // 1. Update order status
      const updatedOrder = await tx.order.update({
        where: { id },
        data: {
          status,
          updatedAt: new Date(),
        },
        include: {
          items: true,
          statusHistory: { orderBy: { createdAt: 'desc' } },
          payment: true,
          shipment: true,
          user: true,
        }
      });

      // 2. Record status change history
      await tx.orderStatusHistory.create({
        data: {
          orderId: id,
          status,
          note: note || `Status updated to ${status} by admin`,
        }
      });

      // 3. Handle stock restoration on cancellation or refund
      if (status === OrderStatus.cancelled || status === OrderStatus.refunded) {
        for (const item of existingOrder.items) {
          if (item.variantId) {
            if (existingOrder.status === OrderStatus.pending) {
              // Order was only pending: release the reservation hold
              await tx.inventory.updateMany({
                where: { variantId: item.variantId },
                data: {
                  reserved: { decrement: item.quantity },
                },
              });
            } else {
              // Order was paid/processing/shipped: return stock quantity to available inventory
              await tx.inventory.updateMany({
                where: { variantId: item.variantId },
                data: {
                  quantity: { increment: item.quantity },
                },
              });
            }

            // Record movement audit
            if (tx.inventoryMovement?.create) {
              await tx.inventoryMovement.create({
                data: {
                  variantId: item.variantId,
                  quantityChange: item.quantity,
                  type: status === OrderStatus.cancelled ? 'CANCELLATION' : 'RETURN',
                  referenceType: 'order',
                  referenceId: id,
                  note: `Order #${id} status changed from ${existingOrder.status} to ${status}`,
                  actorId: adminUser?.id || null,
                },
              });
            }
          }
        }
      }

      // 4. Log admin action to audit logs
      try {
        if (tx.auditLog?.create) {
          await tx.auditLog.create({
            data: {
              userId: adminUser?.id || null,
              userName: adminUser?.email || 'Admin',
              userRole: adminUser?.role || 'admin',
              action: 'UPDATE_ORDER_STATUS',
              entity: 'order',
              entityId: id,
              details: {
                oldStatus: existingOrder.status,
                newStatus: status,
                note,
              }
            }
          });
        }
      } catch (err) {
        this.logger.warn(`Failed to write audit log for order status update: ${err}`);
      }

      // 5. Emit Outbox event for asynchronous notification / webhook dispatch
      if (tx.outboxEvent?.create) {
        await tx.outboxEvent.create({
          data: {
            eventType: 'ORDER_STATUS_CHANGED',
            payload: {
              orderId: id,
              userId: existingOrder.userId,
              oldStatus: existingOrder.status,
              status,
              note,
            },
            status: 'pending',
          },
        });
      }

      this.logger.log(`Order ${id} status updated from ${existingOrder.status} to ${status}`);
      if (this.cacheService?.del) {
        try {
          await this.cacheService.del('admin:orders:kpis');
          await this.cacheService.del(`orders:public:${id}`);
        } catch {
          // Non-blocking cache invalidation
        }
      }
      return updatedOrder;
    }, {
      maxWait: 15000,
      timeout: 20000,
    });
  }

  /**
   * Admin: Delete a single order (cascading to order_items, payments, shipments, and status history).
   */
  async deleteOrderAdmin(
    id: string,
    adminUser?: Partial<Pick<AuthenticatedUser, 'id' | 'email' | 'role'>>,
  ) {
    const existing = await this.prisma.order.findUnique({
      where: { id },
      select: { id: true, total: true, status: true, customerEmail: true },
    });
    if (!existing) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    await this.prisma.order.delete({
      where: { id },
    });

    if (this.cacheService?.del) {
      try {
        await this.cacheService.del('admin:orders:kpis');
        await this.cacheService.del(`orders:public:${id}`);
      } catch {
        // Non-blocking cache invalidation
      }
    }

    try {
      if (this.prisma.auditLog?.create) {
        await this.prisma.auditLog.create({
          data: {
            userId: adminUser?.id || null,
            userName: adminUser?.email || 'Admin',
            userRole: adminUser?.role || 'admin',
            action: 'DELETE_ORDER',
            entity: 'order',
            entityId: id,
            details: {
              total: Number(existing.total),
              status: existing.status,
              customerEmail: existing.customerEmail,
            },
          },
        });
      }
    } catch {
      // Non-blocking audit log write
    }

    return { deleted: true, id };
  }

  /**
   * Admin: Bulk delete selected orders or clear all orders.
   */
  async clearOrdersAdmin(
    adminUser?: Partial<Pick<AuthenticatedUser, 'id' | 'email' | 'role'>>,
    ids?: string[],
  ) {
    const validIds = Array.isArray(ids)
      ? ids.filter((id) => typeof id === 'string' && id.trim().length > 0)
      : [];

    const where: Prisma.OrderWhereInput =
      validIds.length > 0 ? { id: { in: validIds } } : {};

    const result = await this.prisma.order.deleteMany({ where });

    if (this.cacheService) {
      try {
        if (this.cacheService.del) {
          await this.cacheService.del('admin:orders:kpis');
        }
        if (this.cacheService.delByPattern) {
          await this.cacheService.delByPattern('orders:public:');
        }
      } catch {
        // Non-blocking cache invalidation
      }
    }

    try {
      if (this.prisma.auditLog?.create) {
        await this.prisma.auditLog.create({
          data: {
            userId: adminUser?.id || null,
            userName: adminUser?.email || 'Admin',
            userRole: adminUser?.role || 'admin',
            action: validIds.length > 0 ? 'BULK_DELETE_ORDERS' : 'CLEAR_ALL_ORDERS',
            entity: 'order',
            details: {
              deletedCount: result.count,
              targetedIds: validIds.length > 0 ? validIds : 'ALL',
            },
          },
        });
      }
    } catch {
      // Non-blocking audit log write
    }

    return {
      deleted: true,
      deletedCount: result.count,
    };
  }

  // ==========================================
  // ORDER CONFIRMATION EMAIL STATUS & RETRIES
  // ==========================================

  private async findOrderConfirmationOutboxEvent(orderId: string) {
    if (!this.prisma.outboxEvent) {
      return null;
    }

    try {
      if (typeof this.prisma.outboxEvent.findFirst === 'function') {
        const directMatch = await this.prisma.outboxEvent.findFirst({
          where: {
            eventType: 'ORDER_CREATED',
            payload: {
              path: ['orderId'],
              equals: orderId,
            },
          },
          orderBy: { createdAt: 'desc' },
        });
        if (
          directMatch &&
          isPlainObject(directMatch.payload) &&
          directMatch.payload['orderId'] === orderId
        ) {
          return directMatch;
        }
      }

      if (typeof this.prisma.outboxEvent.findMany === 'function') {
        const candidates = await this.prisma.outboxEvent.findMany({
          where: { eventType: 'ORDER_CREATED' },
          orderBy: { createdAt: 'desc' },
          take: 100,
        });
        return (
          candidates.find(
            (evt) => isPlainObject(evt.payload) && evt.payload['orderId'] === orderId,
          ) || null
        );
      }
    } catch {
      // Fallback safely if outbox query is unavailable
    }

    return null;
  }

  private async findOrderConfirmationOutboxEventsMap(orderIds: string[]) {
    const map = new Map<
      string,
      {
        id: string;
        status: string;
        attempts: number;
        lastAttemptedAt: Date | null;
        processedAt: Date | null;
        error: string | null;
        payload: Prisma.JsonValue;
      }
    >();

    if (!orderIds.length || typeof this.prisma.outboxEvent?.findMany !== 'function') {
      return map;
    }

    try {
      const orderIdSet = new Set(orderIds);
      const events = await this.prisma.outboxEvent.findMany({
        where: { eventType: 'ORDER_CREATED' },
        orderBy: { createdAt: 'desc' },
        take: Math.max(orderIds.length * 3, 50),
      });

      for (const evt of events) {
        if (isPlainObject(evt.payload) && typeof evt.payload['orderId'] === 'string') {
          const oid = evt.payload['orderId'];
          if (orderIdSet.has(oid) && !map.has(oid)) {
            map.set(oid, evt);
          }
        }
      }
    } catch {
      // Non-blocking fallback
    }

    return map;
  }

  /**
   * Verifies that the requesting customer (authenticated buyer or verified guest)
   * is authorized to view or retry the confirmation email for the given order.
   */
  private verifyCustomerOrderAccess(
    order: {
      id: string;
      userId: string | null;
      customerEmail: string | null;
      user?: { id: string; email: string } | null;
    },
    user: AuthenticatedUser | null,
    suppliedEmail?: string,
  ): string {
    const authoritativeEmail = (order.customerEmail || order.user?.email || '').trim();

    if (user?.id) {
      const ownsById = order.userId !== null && order.userId === user.id;
      const ownsByVerifiedEmail =
        order.userId === null &&
        Boolean(user.email) &&
        Boolean(authoritativeEmail) &&
        user.email.trim().toLowerCase() === authoritativeEmail.toLowerCase();

      if (!ownsById && !ownsByVerifiedEmail) {
        throw new ForbiddenException(
          'You are not authorized to access or resend the confirmation email for this order.',
        );
      }
      return authoritativeEmail;
    }

    // Guest order verification: must provide matching email (UUID alone is never sufficient)
    if (!suppliedEmail || !suppliedEmail.trim()) {
      throw new ForbiddenException(
        'Email verification is required to access guest order email status.',
      );
    }

    const normalizedSupplied = suppliedEmail.trim().toLowerCase();
    const orderCustomerEmail = (order.customerEmail || '').trim().toLowerCase();
    const orderUserEmail = (order.user?.email || '').trim().toLowerCase();

    if (
      !authoritativeEmail ||
      (normalizedSupplied !== orderCustomerEmail && normalizedSupplied !== orderUserEmail)
    ) {
      throw new NotFoundException(`Order with ID ${order.id} not found`);
    }

    return authoritativeEmail;
  }

  /**
   * Customer endpoint: Retrieve sanitized email delivery status for an order.
   */
  async getCustomerOrderEmailStatus(
    orderId: string,
    user: AuthenticatedUser | null,
    email?: string,
  ): Promise<CustomerEmailDeliveryInfo> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${orderId} not found`);
    }

    const recipientEmail = this.verifyCustomerOrderAccess(order, user, email);
    const outboxEvent = await this.findOrderConfirmationOutboxEvent(order.id);
    const info = mapOutboxEventToEmailDeliveryInfo(
      order.id,
      recipientEmail,
      outboxEvent,
      this.getMaxEmailAttempts(),
    );
    return toCustomerEmailDeliveryInfo(info);
  }

  /**
   * Customer endpoint: Request a confirmation email resend.
   * Protected by ownership/guest verification, rate limiting, and atomic concurrency locks.
   */
  async resendOrderConfirmationForCustomer(
    orderId: string,
    user: AuthenticatedUser | null,
    email?: string,
  ): Promise<{
    success: boolean;
    message: string;
    emailDelivery: CustomerEmailDeliveryInfo;
  }> {
    const order = await this.fetchOrderForEmailDispatch(orderId);
    if (!order) {
      throw new NotFoundException(`Order with ID ${orderId} not found`);
    }

    const recipientEmail = this.verifyCustomerOrderAccess(order, user, email);
    const existingOutbox = await this.findOrderConfirmationOutboxEvent(order.id);
    const maxAttempts = this.getMaxEmailAttempts();
    const currentInfo = mapOutboxEventToEmailDeliveryInfo(
      order.id,
      recipientEmail,
      existingOutbox,
      maxAttempts,
    );

    if (currentInfo.status === 'PROCESSING') {
      throw new ConflictException(
        'Your confirmation email is currently being processed. Please wait.',
      );
    }

    if (currentInfo.status === 'DELIVERED') {
      throw new ConflictException(
        'Your order confirmation email has already been delivered.',
      );
    }

    // Enforce application-level per-order resend cooldown
    if (existingOutbox && isPlainObject(existingOutbox.payload)) {
      const lastManualCustomerResendAt = existingOutbox.payload['lastManualCustomerResendAt'];
      if (typeof lastManualCustomerResendAt === 'string') {
        const elapsedMs = Date.now() - Date.parse(lastManualCustomerResendAt);
        const cooldownMs = this.getCustomerResendCooldownMs();
        if (!Number.isNaN(elapsedMs) && elapsedMs < cooldownMs) {
          throw new HttpException(
            'Please wait a moment before requesting another confirmation email.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
      }
    }

    const updatedInfo = await this.executeOrderEmailRetry(
      order,
      recipientEmail,
      existingOutbox,
      { initiatedBy: 'customer' },
    );

    const customerInfo = toCustomerEmailDeliveryInfo(updatedInfo);
    const succeeded =
      updatedInfo.status === 'ACCEPTED' || updatedInfo.status === 'DELIVERED';

    return {
      success: succeeded,
      message: succeeded
        ? 'Your confirmation email has been resent.'
        : "We couldn't send your confirmation email right now. Please try again shortly.",
      emailDelivery: customerInfo,
    };
  }

  /**
   * Admin endpoint: Retrieve full email delivery diagnostics for an order.
   */
  async getAdminOrderEmailStatus(orderId: string): Promise<EmailDeliveryInfo> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${orderId} not found`);
    }

    const recipientEmail = (order.customerEmail || order.user?.email || '').trim();
    const outboxEvent = await this.findOrderConfirmationOutboxEvent(order.id);
    return mapOutboxEventToEmailDeliveryInfo(
      order.id,
      recipientEmail,
      outboxEvent,
      this.getMaxEmailAttempts(),
    );
  }

  /**
   * Admin endpoint: Manually retry a confirmation email and record an administrator audit log.
   */
  async retryOrderConfirmationForAdmin(
    orderId: string,
    adminUser: Partial<Pick<AuthenticatedUser, 'id' | 'email' | 'role'>> | null,
  ): Promise<{
    success: boolean;
    message: string;
    emailDelivery: EmailDeliveryInfo;
  }> {
    if (
      !adminUser ||
      !adminUser.id ||
      (adminUser.role !== 'admin' && adminUser.role !== 'super_admin')
    ) {
      throw new ForbiddenException(
        'Only authorized administrators can manually retry confirmation emails.',
      );
    }

    const order = await this.fetchOrderForEmailDispatch(orderId);
    if (!order) {
      throw new NotFoundException(`Order with ID ${orderId} not found`);
    }

    const recipientEmail = (order.customerEmail || order.user?.email || '').trim();
    const existingOutbox = await this.findOrderConfirmationOutboxEvent(order.id);

    if (
      existingOutbox &&
      isPlainObject(existingOutbox.payload) &&
      typeof existingOutbox.payload['orderId'] === 'string' &&
      existingOutbox.payload['orderId'] !== order.id
    ) {
      throw new BadRequestException('Email event does not belong to the specified order.');
    }

    const updatedInfo = await this.executeOrderEmailRetry(
      order,
      recipientEmail,
      existingOutbox,
      {
        initiatedBy: 'admin',
        adminId: adminUser.id,
        adminEmail: adminUser.email || 'Admin',
        adminRole: adminUser.role,
      },
    );

    // Record administrator retry action in audit_logs
    try {
      if (this.prisma.auditLog?.create) {
        await this.prisma.auditLog.create({
          data: {
            userId: adminUser.id,
            userName: adminUser.email || 'Admin',
            userRole: adminUser.role,
            action: 'RETRY_ORDER_CONFIRMATION_EMAIL',
            entity: 'order',
            entityId: order.id,
            details: {
              emailType: 'ORDER_CONFIRMATION',
              status: updatedInfo.status,
              attempts: updatedInfo.attempts,
              providerMessageId: updatedInfo.providerMessageId,
              lastError: updatedInfo.lastError,
            },
          },
        });
      }
    } catch (auditErr: unknown) {
      this.logger.warn(
        `Failed to write audit log for admin email retry on order ${order.id}: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
      );
    }

    const succeeded =
      updatedInfo.status === 'ACCEPTED' || updatedInfo.status === 'DELIVERED';

    return {
      success: succeeded,
      message: succeeded
        ? 'Confirmation email retry accepted by email provider.'
        : `Confirmation email retry failed: ${updatedInfo.lastError || 'Provider rejected request.'}`,
      emailDelivery: updatedInfo,
    };
  }

  /**
   * Transitions an order's confirmation email status to DELIVERED when confirmed by a verified provider webhook.
   */
  async confirmOrderEmailDelivered(
    orderId: string,
    providerMessageId?: string,
    deliveredAtIso?: string,
  ): Promise<EmailDeliveryInfo> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: { select: { id: true, email: true } },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${orderId} not found`);
    }

    const recipientEmail = (order.customerEmail || order.user?.email || '').trim();
    const existingOutbox = await this.findOrderConfirmationOutboxEvent(order.id);
    const confirmedAt = deliveredAtIso || new Date().toISOString();

    if (existingOutbox && this.prisma.outboxEvent?.update) {
      const basePayload = isPlainObject(existingOutbox.payload)
        ? { ...existingOutbox.payload }
        : { orderId: order.id };
      const updated = await this.prisma.outboxEvent.update({
        where: { id: existingOutbox.id },
        data: {
          status: 'completed',
          processedAt: new Date(confirmedAt),
          error: null,
          payload: {
            ...basePayload,
            emailType: 'ORDER_CONFIRMATION',
            emailStatus: 'DELIVERED',
            deliveredAt: confirmedAt,
            providerMessageId:
              providerMessageId ||
              (typeof basePayload['providerMessageId'] === 'string'
                ? basePayload['providerMessageId']
                : null),
            lastError: null,
            nextRetryAt: null,
          },
        },
      });

      if (this.cacheService?.del) {
        await this.cacheService.del(`orders:public:${order.id}`);
      }

      return mapOutboxEventToEmailDeliveryInfo(
        order.id,
        recipientEmail,
        updated,
        this.getMaxEmailAttempts(),
      );
    }

    return mapOutboxEventToEmailDeliveryInfo(
      order.id,
      recipientEmail,
      {
        status: 'completed',
        attempts: 1,
        lastAttemptedAt: confirmedAt,
        processedAt: confirmedAt,
        error: null,
        payload: {
          orderId: order.id,
          customerEmail: recipientEmail,
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'DELIVERED',
          deliveredAt: confirmedAt,
          providerMessageId: providerMessageId || null,
        },
      },
      this.getMaxEmailAttempts(),
    );
  }

  private async fetchOrderForEmailDispatch(orderId: string) {
    return this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          include: {
            variant: {
              select: {
                product: {
                  select: {
                    media: {
                      orderBy: { position: 'asc' },
                      take: 1,
                      select: {
                        url: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        payment: true,
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            addresses: {
              take: 1,
              orderBy: { createdAt: 'desc' },
              select: {
                addressLine: true,
                city: true,
                postalCode: true,
                country: true,
              },
            },
          },
        },
      },
    });
  }

  private async executeOrderEmailRetry(
    order: NonNullable<Awaited<ReturnType<OrdersService['fetchOrderForEmailDispatch']>>>,
    recipientEmail: string,
    existingOutbox: Awaited<ReturnType<OrdersService['findOrderConfirmationOutboxEvent']>>,
    meta: {
      initiatedBy: 'customer' | 'admin';
      adminId?: string;
      adminEmail?: string;
      adminRole?: string;
    },
  ): Promise<EmailDeliveryInfo> {
    if (!this.emailService) {
      throw new BadRequestException('Email service is not configured.');
    }

    const maxAttempts = this.getMaxEmailAttempts();
    const staleThreshold = new Date(Date.now() - 5 * 60 * 1000);
    const previousAttempts =
      existingOutbox && typeof existingOutbox.attempts === 'number'
        ? existingOutbox.attempts
        : 0;
    let targetOutbox = existingOutbox;

    // 1. Reuse existing outbox event or create one if none existed yet
    if (targetOutbox) {
      const currentInfo = mapOutboxEventToEmailDeliveryInfo(
        order.id,
        recipientEmail,
        targetOutbox,
        maxAttempts,
      );
      if (currentInfo.status === 'PROCESSING') {
        throw new ConflictException(
          'Confirmation email is currently being processed for this order.',
        );
      }

      if (typeof this.prisma.outboxEvent?.updateMany === 'function') {
        const claim = await this.prisma.outboxEvent.updateMany({
          where: {
            id: targetOutbox.id,
            OR: [
              { status: { in: ['pending', 'failed', 'permanent_failure', 'completed'] } },
              { status: 'processing', lastAttemptedAt: { lt: staleThreshold } },
            ],
          },
          data: {
            status: 'processing',
            lastAttemptedAt: new Date(),
            attempts: { increment: 1 },
          },
        });

        if (claim.count === 0) {
          throw new ConflictException(
            'Confirmation email is currently being processed for this order.',
          );
        }
      }
    } else if (this.prisma.outboxEvent?.create) {
      targetOutbox = await this.prisma.outboxEvent.create({
        data: {
          eventType: 'ORDER_CREATED',
          status: 'processing',
          attempts: 1,
          lastAttemptedAt: new Date(),
          payload: {
            orderId: order.id,
            userId: order.userId || null,
            customerEmail: recipientEmail,
            emailType: 'ORDER_CONFIRMATION',
            emailStatus: 'PROCESSING',
            retryGeneration: 1,
          },
        },
      });
    }

    const existingPayload: Record<string, unknown> =
      targetOutbox && isPlainObject(targetOutbox.payload)
        ? { ...targetOutbox.payload }
        : { orderId: order.id, customerEmail: recipientEmail };

    const newAttempts = previousAttempts + 1;

    const wasAmbiguousTimeout = Boolean(existingPayload['ambiguousTimeout']);
    const prevGeneration =
      typeof existingPayload['retryGeneration'] === 'number'
        ? existingPayload['retryGeneration']
        : 0;
    const nextGeneration = wasAmbiguousTimeout ? prevGeneration : prevGeneration + 1;

    const keyInfo = buildEmailIdempotencyKey(order.id, {
      existingKey:
        typeof existingPayload['idempotencyKey'] === 'string'
          ? existingPayload['idempotencyKey']
          : null,
      existingKeyCreatedAt:
        typeof existingPayload['idempotencyKeyCreatedAt'] === 'string'
          ? existingPayload['idempotencyKeyCreatedAt']
          : null,
      preserveKeyForAmbiguousTimeout: wasAmbiguousTimeout,
      retryGeneration: nextGeneration,
    });

    const userFullName = order.user
      ? [order.user.firstName, order.user.lastName].filter(Boolean).join(' ').trim()
      : '';
    const recipientName = order.customerName || userFullName || 'Valued Customer';
    const customerPhone = order.customerPhone || order.user?.phone || undefined;

    let shippingAddress = order.shippingAddress || undefined;
    if (!shippingAddress && order.user?.addresses && order.user.addresses.length > 0) {
      const addr = order.user.addresses[0];
      const parts = [addr.addressLine, addr.city, addr.postalCode, addr.country].filter(Boolean);
      if (parts.length > 0) {
        shippingAddress = parts.join(', ');
      }
    }

    const items = (order.items || []).map((item) => ({
      name: item.productName,
      sku: item.sku,
      quantity: item.quantity,
      price: Number(item.price),
      imageUrl: item.variant?.product?.media?.[0]?.url || undefined,
    }));

    const subtotal = order.subtotal ? Number(order.subtotal) : Number(order.total);
    const shippingCost = Number(order.shippingCost ?? 0);
    const discount = order.discount ? Number(order.discount) : undefined;
    const tax = order.tax !== null && order.tax !== undefined ? Number(order.tax) : 0;
    const total = Number(order.total);
    const paymentMethod = order.payment?.provider || 'Wire Bank transfer';

    const emailResult = await this.emailService.sendOrderConfirmationEmail({
      orderId: order.id,
      orderNumber: order.orderNumber,
      customerEmail: recipientEmail,
      customerName: recipientName,
      customerPhone,
      shippingAddress,
      shippingMethodName: order.shippingMethodName || undefined,
      shippingCost,
      subtotal,
      discount,
      tax,
      taxName: order.taxName || 'Commercial Sales Tax',
      currency: PLATFORM_CURRENCY,
      total,
      paymentMethod,
      orderDate: order.createdAt.toUTCString(),
      deliveryNotes: order.deliveryNotes || undefined,
      items,
      notificationId:
        typeof existingPayload['inAppNotificationId'] === 'string'
          ? existingPayload['inAppNotificationId']
          : undefined,
      idempotencyKey: keyInfo.key,
    });

    const nowIso = new Date().toISOString();
    const nextRetryAt =
      emailResult.success || !emailResult.retryable || newAttempts >= maxAttempts
        ? null
        : calculateNextRetryAt(newAttempts).toISOString();

    const updatedPayload: Prisma.InputJsonObject = {
      ...existingPayload,
      orderId: order.id,
      customerEmail: recipientEmail,
      emailType: 'ORDER_CONFIRMATION',
      emailStatus: emailResult.status,
      providerMessageId: emailResult.messageId || null,
      lastAttemptedAt: nowIso,
      lastError: emailResult.success
        ? null
        : emailResult.sanitizedError || emailResult.error || null,
      nextRetryAt,
      ambiguousTimeout: Boolean(emailResult.ambiguousTimeout),
      idempotencyKey: keyInfo.key,
      idempotencyKeyCreatedAt: keyInfo.createdAt,
      retryGeneration: nextGeneration,
      lastRetryInitiatedBy: meta.initiatedBy,
      ...(meta.initiatedBy === 'customer' ? { lastManualCustomerResendAt: nowIso } : {}),
      ...(meta.initiatedBy === 'admin'
        ? {
            lastAdminRetryBy: meta.adminEmail || meta.adminId || 'Admin',
            lastAdminRetryAt: nowIso,
          }
        : {}),
    };

    const nextOutboxStatus = emailResult.success
      ? 'completed'
      : !emailResult.retryable
        ? 'permanent_failure'
        : newAttempts >= maxAttempts
          ? 'failed'
          : 'pending';

    let finalOutboxRecord: {
      id?: string;
      status: string;
      attempts: number;
      lastAttemptedAt: Date;
      processedAt: Date | null;
      error: string | null;
      payload: unknown;
    } = {
      id: targetOutbox?.id,
      status: nextOutboxStatus,
      attempts: newAttempts,
      lastAttemptedAt: new Date(nowIso),
      processedAt: emailResult.success ? new Date(nowIso) : null,
      error: emailResult.success
        ? null
        : (emailResult.sanitizedError || emailResult.error || 'Email send failed').slice(0, 500),
      payload: updatedPayload,
    };

    if (targetOutbox?.id && typeof this.prisma.outboxEvent?.update === 'function') {
      finalOutboxRecord = await this.prisma.outboxEvent.update({
        where: { id: targetOutbox.id },
        data: {
          status: nextOutboxStatus,
          attempts: newAttempts,
          lastAttemptedAt: new Date(nowIso),
          processedAt: emailResult.success ? new Date(nowIso) : null,
          error: finalOutboxRecord.error,
          payload: updatedPayload,
        },
      });
    }

    if (this.cacheService?.del) {
      try {
        await this.cacheService.del(`orders:public:${order.id}`);
      } catch {
        // Non-blocking cache invalidation
      }
    }

    return mapOutboxEventToEmailDeliveryInfo(
      order.id,
      recipientEmail,
      finalOutboxRecord,
      maxAttempts,
    );
  }
}

