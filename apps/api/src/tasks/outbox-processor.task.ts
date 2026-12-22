import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../database/prisma.service';
import { NotificationType, Prisma } from '@prisma/client';
import {
  EmailService,
  EmailSendResult,
  buildEmailIdempotencyKey,
  calculateNextRetryAt,
  classifyEmailError,
  redactSensitiveText,
} from '../modules/email/email.service';

export interface ClaimedOutboxEvent {
  id: string;
  eventType: string;
  payload: unknown;
  attempts: number;
}

interface OrderCreatedPayload {
  orderId: string;
  userId?: string;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  shippingAddress?: string;
  shippingMethodName?: string;
  shippingCost?: number;
  subtotal?: number;
  discount?: number;
  tax?: number;
  taxName?: string;
  currency?: string;
  deliveryNotes?: string;
  paymentMethod?: string;
  total?: number;
  inAppNotificationId?: string;
  idempotencyKey?: string;
  idempotencyKeyCreatedAt?: string;
  ambiguousTimeout?: boolean;
  retryGeneration?: number;
}

interface OrderPaidPayload {
  orderId: string;
  userId?: string;
  amount?: number;
}

interface OrderStatusChangedPayload {
  orderId: string;
  userId?: string;
  status: string;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * OutboxProcessorTask
 *
 * Implements the Transactional Outbox pattern.
 * Concurrency-safe across multiple node instances using PostgreSQL row-level
 * locks (`FOR UPDATE SKIP LOCKED`).
 * Includes exponential backoff with jitter for retried events, permanent failure
 * classification, and recovery of stalled processing events older than 5 minutes.
 */
@Injectable()
export class OutboxProcessorTask {
  private readonly logger = new Logger(OutboxProcessorTask.name);
  private isRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
  ) {}

  private getMaxAttempts(): number {
    const raw = Number(process.env.EMAIL_MAX_RETRY_ATTEMPTS);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 3;
  }

  @Cron('*/10 * * * * *')
  async processOutboxEvents(): Promise<void> {
    if (this.isRunning) {
      return; // In-process throttle guard
    }

    this.isRunning = true;
    const maxAttempts = this.getMaxAttempts();

    try {
      // Concurrency-safe atomic claim:
      // Locks up to 20 candidate rows skipping already-locked rows by other worker instances.
      // Simultaneously transitions status to 'processing' and increments attempts.
      // Uses withRetry to handle transient Supabase pooler socket reconnects gracefully.
      const claimedEvents = await this.prisma.withRetry(() =>
        this.prisma.$queryRaw<ClaimedOutboxEvent[]>`
          UPDATE outbox_events
          SET status = 'processing',
              last_attempted_at = NOW(),
              attempts = attempts + 1
          WHERE id IN (
            SELECT id
            FROM outbox_events
            WHERE (
              status = 'pending'
              OR (status = 'processing' AND last_attempted_at < NOW() - INTERVAL '5 minutes')
            )
            AND attempts < ${maxAttempts}
            AND (
              (payload->>'nextRetryAt') IS NULL
              OR (payload->>'nextRetryAt')::timestamptz <= NOW()
            )
            AND (
              last_attempted_at IS NULL
              OR (payload->>'nextRetryAt') IS NOT NULL
              OR last_attempted_at < NOW() - (power(2, attempts) * INTERVAL '15 seconds')
            )
            ORDER BY created_at ASC
            LIMIT 20
            FOR UPDATE SKIP LOCKED
          )
          RETURNING id, event_type AS "eventType", payload, attempts;
        `,
      );

      if (!claimedEvents || claimedEvents.length === 0) {
        return;
      }

      for (const event of claimedEvents) {
        await this.handleEvent(event);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('P1001') || msg.includes("Can't reach database server")) {
        this.logger.warn(
          `[Transient Pooler Notice] Outbox processing cycle deferred until pooler socket reconnects: ${msg.slice(0, 100)}`,
        );
      } else {
        this.logger.error('Error in outbox processing cycle', redactSensitiveText(msg));
      }
    } finally {
      this.isRunning = false;
    }
  }

  async handleEvent(event: ClaimedOutboxEvent): Promise<void> {
    const maxAttempts = this.getMaxAttempts();
    const existingPayload: Record<string, unknown> = isRecord(event.payload)
      ? { ...event.payload }
      : {};

    try {
      // Dispatch based on event type
      switch (event.eventType) {
        case 'ORDER_CREATED':
          if (typeof existingPayload['orderId'] === 'string') {
            const p: OrderCreatedPayload = {
              orderId: existingPayload['orderId'],
              userId:
                typeof existingPayload['userId'] === 'string'
                  ? existingPayload['userId']
                  : undefined,
              customerEmail:
                typeof existingPayload['customerEmail'] === 'string'
                  ? existingPayload['customerEmail']
                  : undefined,
              customerName:
                typeof existingPayload['customerName'] === 'string'
                  ? existingPayload['customerName']
                  : undefined,
              customerPhone:
                typeof existingPayload['customerPhone'] === 'string'
                  ? existingPayload['customerPhone']
                  : undefined,
              shippingAddress:
                typeof existingPayload['shippingAddress'] === 'string'
                  ? existingPayload['shippingAddress']
                  : undefined,
              shippingMethodName:
                typeof existingPayload['shippingMethodName'] === 'string'
                  ? existingPayload['shippingMethodName']
                  : undefined,
              shippingCost:
                typeof existingPayload['shippingCost'] === 'number'
                  ? existingPayload['shippingCost']
                  : undefined,
              subtotal:
                typeof existingPayload['subtotal'] === 'number'
                  ? existingPayload['subtotal']
                  : undefined,
              discount:
                typeof existingPayload['discount'] === 'number'
                  ? existingPayload['discount']
                  : undefined,
              deliveryNotes:
                typeof existingPayload['deliveryNotes'] === 'string'
                  ? existingPayload['deliveryNotes']
                  : undefined,
              paymentMethod:
                typeof existingPayload['paymentMethod'] === 'string'
                  ? existingPayload['paymentMethod']
                  : undefined,
              total:
                typeof existingPayload['total'] === 'number'
                  ? existingPayload['total']
                  : undefined,
              inAppNotificationId:
                typeof existingPayload['inAppNotificationId'] === 'string'
                  ? existingPayload['inAppNotificationId']
                  : undefined,
              idempotencyKey:
                typeof existingPayload['idempotencyKey'] === 'string'
                  ? existingPayload['idempotencyKey']
                  : undefined,
              idempotencyKeyCreatedAt:
                typeof existingPayload['idempotencyKeyCreatedAt'] === 'string'
                  ? existingPayload['idempotencyKeyCreatedAt']
                  : undefined,
              ambiguousTimeout: Boolean(existingPayload['ambiguousTimeout']),
              retryGeneration:
                typeof existingPayload['retryGeneration'] === 'number'
                  ? existingPayload['retryGeneration']
                  : 0,
            };

            const outcome = await this.processOrderCreated(p);
            const updatedPayload: Prisma.InputJsonObject = {
              ...existingPayload,
              emailType: 'ORDER_CONFIRMATION',
              emailStatus: outcome.result.status,
              providerMessageId: outcome.result.messageId || null,
              lastAttemptedAt: new Date().toISOString(),
              inAppNotificationId: outcome.notificationId || p.inAppNotificationId || null,
              idempotencyKey: outcome.idempotencyKey,
              idempotencyKeyCreatedAt: outcome.idempotencyKeyCreatedAt,
              ambiguousTimeout: Boolean(outcome.result.ambiguousTimeout),
              lastError: outcome.result.success
                ? null
                : outcome.result.sanitizedError || outcome.result.error || null,
              nextRetryAt:
                outcome.result.success ||
                !outcome.result.retryable ||
                event.attempts >= maxAttempts
                  ? null
                  : calculateNextRetryAt(event.attempts).toISOString(),
            };

            if (outcome.result.success) {
              await this.prisma.withRetry(() =>
                this.prisma.outboxEvent.update({
                  where: { id: event.id },
                  data: {
                    status: 'completed',
                    processedAt: new Date(),
                    error: null,
                    payload: updatedPayload,
                  },
                }),
              );
              return;
            }

            const failureStatus = !outcome.result.retryable
              ? 'permanent_failure'
              : event.attempts >= maxAttempts
                ? 'failed'
                : 'pending';

            const sanitizedErr = (
              outcome.result.sanitizedError ||
              outcome.result.error ||
              'Order confirmation email delivery failed.'
            ).slice(0, 500);

            this.logger.warn(
              `Outbox ORDER_CREATED event ${event.id} (attempt ${event.attempts}/${maxAttempts}) transitioned to ${failureStatus}: ${sanitizedErr}`,
            );

            await this.prisma.withRetry(() =>
              this.prisma.outboxEvent.update({
                where: { id: event.id },
                data: {
                  status: failureStatus,
                  error: sanitizedErr,
                  payload: updatedPayload,
                },
              }),
            );
            return;
          }
          break;

        case 'ORDER_PAID':
          if (typeof existingPayload['orderId'] === 'string') {
            const p: OrderPaidPayload = {
              orderId: existingPayload['orderId'],
              userId:
                typeof existingPayload['userId'] === 'string'
                  ? existingPayload['userId']
                  : undefined,
              amount:
                typeof existingPayload['amount'] === 'number'
                  ? existingPayload['amount']
                  : undefined,
            };
            await this.processOrderPaid(p);
          }
          break;

        case 'ORDER_STATUS_CHANGED':
          if (
            typeof existingPayload['orderId'] === 'string' &&
            typeof existingPayload['status'] === 'string'
          ) {
            const p: OrderStatusChangedPayload = {
              orderId: existingPayload['orderId'],
              userId:
                typeof existingPayload['userId'] === 'string'
                  ? existingPayload['userId']
                  : undefined,
              status: existingPayload['status'],
            };
            await this.processOrderStatusChanged(p);
          }
          break;

        default:
          this.logger.warn(`Unknown outbox event type: ${event.eventType}`);
          break;
      }

      // Mark completed for non-ORDER_CREATED events
      await this.prisma.withRetry(() =>
        this.prisma.outboxEvent.update({
          where: { id: event.id },
          data: {
            status: 'completed',
            processedAt: new Date(),
            error: null,
          },
        }),
      );
    } catch (err: unknown) {
      const errorMessage = redactSensitiveText(
        err instanceof Error ? err.message : String(err),
      );
      this.logger.error(
        `Failed to process outbox event ${event.id} (attempt ${event.attempts}): ${errorMessage}`,
      );

      const classification = classifyEmailError(null, errorMessage);
      const nextStatus = !classification.retryable
        ? 'permanent_failure'
        : event.attempts >= maxAttempts
          ? 'failed'
          : 'pending';

      const nextRetryAt =
        nextStatus === 'pending' ? calculateNextRetryAt(event.attempts).toISOString() : null;

      await this.prisma.withRetry(() =>
        this.prisma.outboxEvent.update({
          where: { id: event.id },
          data: {
            status: nextStatus,
            error: classification.sanitizedError.slice(0, 500),
            payload: {
              ...existingPayload,
              emailStatus: classification.status,
              lastError: classification.sanitizedError,
              lastAttemptedAt: new Date().toISOString(),
              nextRetryAt,
            },
          },
        }),
      );
    }
  }

  private async processOrderCreated(payload: OrderCreatedPayload): Promise<{
    result: EmailSendResult;
    notificationId?: string;
    idempotencyKey: string;
    idempotencyKeyCreatedAt: string;
  }> {
    const keyInfo = buildEmailIdempotencyKey(payload.orderId, {
      existingKey: payload.idempotencyKey,
      existingKeyCreatedAt: payload.idempotencyKeyCreatedAt,
      preserveKeyForAmbiguousTimeout: payload.ambiguousTimeout,
      retryGeneration: payload.retryGeneration ?? 0,
    });

    if (!payload.orderId) {
      return {
        result: {
          success: false,
          status: 'PERMANENT_FAILURE',
          retryable: false,
          error: 'Missing orderId in payload',
          sanitizedError: 'Order reference missing from email event payload.',
        },
        idempotencyKey: keyInfo.key,
        idempotencyKeyCreatedAt: keyInfo.createdAt,
      };
    }

    // Fetch full order record with snapshot items, payment, and user with addresses
    const order = await this.prisma.withRetry(() =>
      this.prisma.order.findUnique({
        where: { id: payload.orderId },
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
      }),
    );

    if (!order) {
      this.logger.warn(`Order ${payload.orderId} not found during outbox event processing`);
      return {
        result: {
          success: false,
          status: 'PERMANENT_FAILURE',
          retryable: false,
          error: `Order ${payload.orderId} not found`,
          sanitizedError: 'Associated order record could not be found.',
        },
        idempotencyKey: keyInfo.key,
        idempotencyKeyCreatedAt: keyInfo.createdAt,
      };
    }

    let notificationId: string | undefined = payload.inAppNotificationId;

    // 1. In-app notification for authenticated users (only create once across retries)
    if (order.userId && !notificationId && this.prisma.notification?.create) {
      try {
        const notif = await this.prisma.notification.create({
          data: {
            userId: order.userId,
            type: NotificationType.order_created,
            title: 'Order Placed',
            message: `Your order #${order.id.slice(0, 8)} has been placed successfully.`,
          },
        });
        notificationId = notif.id;
      } catch (notifErr: unknown) {
        this.logger.warn(
          `Failed to create in-app notification for order ${order.id}: ${notifErr instanceof Error ? notifErr.message : String(notifErr)}`,
        );
      }
    }

    // 2. Resolve customer email from authoritative user relation, order snapshot, or event payload
    const recipientEmail =
      order.customerEmail || order.user?.email || payload.customerEmail;

    if (!recipientEmail || !recipientEmail.includes('@')) {
      this.logger.warn(`No valid recipient email address for order #${order.id}; skipped email delivery`);
      return {
        result: {
          success: false,
          status: 'PERMANENT_FAILURE',
          retryable: false,
          error: 'Invalid recipient email address',
          sanitizedError: 'No valid recipient email address associated with this order.',
        },
        notificationId,
        idempotencyKey: keyInfo.key,
        idempotencyKeyCreatedAt: keyInfo.createdAt,
      };
    }

    // 3. Build customer display name from existing user relation (firstName / lastName) or payload
    const userFullName = order.user
      ? [order.user.firstName, order.user.lastName].filter(Boolean).join(' ').trim()
      : '';
    const recipientName =
      order.customerName || userFullName || payload.customerName || 'Valued Customer';

    // 4. Resolve customer contact phone
    const customerPhone =
      order.customerPhone || order.user?.phone || payload.customerPhone || undefined;

    // 5. Resolve shipping address from order snapshot, payload, or user's registered address
    let shippingAddress = order.shippingAddress || payload.shippingAddress || undefined;
    if (!shippingAddress && order.user?.addresses && order.user.addresses.length > 0) {
      const addr = order.user.addresses[0];
      const addressParts = [addr.addressLine, addr.city, addr.postalCode, addr.country].filter(Boolean);
      if (addressParts.length > 0) {
        shippingAddress = addressParts.join(', ');
      }
    }

    // 6. Map itemized snapshot and calculate subtotal
    const items = (order.items || []).map((item) => ({
      name: item.productName,
      sku: item.sku,
      quantity: item.quantity,
      price: Number(item.price),
      imageUrl: item.variant?.product?.media?.[0]?.url || undefined,
    }));

    const calculatedSubtotal = items.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0,
    );
    const subtotal =
      payload.subtotal ?? (calculatedSubtotal > 0 ? calculatedSubtotal : Number(order.total));
    const shippingCost = payload.shippingCost ?? Number(order.shippingCost ?? 0);
    const tax = typeof payload.tax === 'number' ? payload.tax : (order.tax ? Number(order.tax) : 0);
    const taxName = payload.taxName || order.taxName || 'Commercial Sales Tax';
    const total = Number(order.total);

    // 7. Calculate or retrieve discount with precise decimals
    let discount = payload.discount ?? (order.discount ? Number(order.discount) : undefined);
    if (discount === undefined && subtotal > 0) {
      const computedDiscount = Math.round((subtotal + shippingCost - total) * 100) / 100;
      if (computedDiscount > 0) {
        discount = computedDiscount;
      }
    }

    // 8. Payment method from payment relation or event payload
    const paymentMethod =
      order.payment?.provider || payload.paymentMethod || 'Wire Bank transfer';

    // 9. Delivery notes from order snapshot or payload
    const deliveryNotes = order.deliveryNotes || payload.deliveryNotes || undefined;

    // 10. Dispatch Order Confirmation Email
    const emailResult = await this.emailService.sendOrderConfirmationEmail({
      orderId: order.id,
      orderNumber: order.orderNumber,
      customerEmail: recipientEmail,
      customerName: recipientName,
      customerPhone,
      shippingAddress,
      shippingMethodName: order.shippingMethodName || payload.shippingMethodName || undefined,
      shippingCost,
      subtotal,
      discount,
      tax,
      taxName,
      currency: 'USD',
      total,
      paymentMethod,
      orderDate: order.createdAt.toUTCString(),
      deliveryNotes,
      items,
      notificationId,
      idempotencyKey: keyInfo.key,
    });

    return {
      result: emailResult,
      notificationId,
      idempotencyKey: keyInfo.key,
      idempotencyKeyCreatedAt: keyInfo.createdAt,
    };
  }

  private async processOrderPaid(payload: OrderPaidPayload): Promise<void> {
    if (!payload.userId) return;

    await this.prisma.notification.create({
      data: {
        userId: payload.userId,
        type: NotificationType.order_paid,
        title: 'Payment Confirmed',
        message: `Payment for order #${payload.orderId.slice(0, 8)} has been confirmed.`,
      },
    });
  }

  private async processOrderStatusChanged(payload: OrderStatusChangedPayload): Promise<void> {
    if (!payload.userId) return;

    let notificationType: NotificationType = NotificationType.system;
    if (payload.status === 'shipped') notificationType = NotificationType.order_shipped;
    else if (payload.status === 'delivered') notificationType = NotificationType.order_delivered;

    await this.prisma.notification.create({
      data: {
        userId: payload.userId,
        type: notificationType,
        title: `Order Status: ${payload.status.toUpperCase()}`,
        message: `Order #${payload.orderId.slice(0, 8)} status updated to ${payload.status}.`,
      },
    });
  }
}
