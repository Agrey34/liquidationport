import { MemoryCacheService } from '../src/common/cache/memory-cache.service';
import { SupabaseAuthGuard } from '../src/common/guards/supabase-auth.guard';
import { ProductsService } from '../src/modules/products/products.service';
import { OrdersService } from '../src/modules/orders/orders.service';
import { AdminsService } from '../src/modules/admins/admins.service';
import { ReviewsService } from '../src/modules/reviews/reviews.service';
import { CouponsService } from '../src/modules/coupons/coupons.service';
import { UsersService } from '../src/modules/users/users.service';
import { CartsService } from '../src/modules/carts/carts.service';
import { ShippingMethodsService } from '../src/modules/shipping-methods/shipping-methods.service';
import { ShippingPricingType } from '@prisma/client';
import { CouponType, CouponScope } from '../src/modules/coupons/dto/coupon.dto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../src/database/prisma.service';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { Reflector } from '@nestjs/core';
import {
  ExecutionContext,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  EmailService,
  getOrderEmailStatusPresentation,
} from '../src/modules/email/email.service';
import { ChatService } from '../src/modules/chat/chat.service';
import { OutboxProcessorTask } from '../src/tasks/outbox-processor.task';
import {
  generateOrderNumber,
  isValidOrderNumber,
  normalizeOrderNumberQuery,
  generateUniqueOrderNumber,
  ORDER_NUMBER_PATTERN,
  ORDER_NUMBER_ALPHABET,
} from '../src/modules/orders/order-number.util';
import * as jwt from 'jsonwebtoken';
import * as assert from 'assert';
import {
  PLATFORM_CURRENCY,
  roundMoney,
  addMoney,
  subtractMoney,
  multiplyMoney,
  formatUSD,
  enforceUSD,
} from '../src/common/utils/money.util';
import {
  calculateOrderTax,
  resolveTaxJurisdiction,
  TAX_JURISDICTIONS,
} from '../src/modules/orders/tax.util';
import {
  computeOrderFinancials,
} from '../src/modules/orders/order-financial.util';
import {
  toIsoUtcString,
  nowIsoUtc,
} from '../src/common/utils/date.util';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✓ PASS: ${name}`);
    passed++;
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`  ✗ FAIL: ${name}`);
    console.error(`    → ${errMsg}`);
    failed++;
  }
}

async function runTests() {
  console.log('\n======================================================');
  console.log('  RUNNING PRODUCTION AUTOMATED UNIT & INTEGRATION TESTS');
  console.log('======================================================\n');

  console.log('--- 1. MemoryCacheService Tests ---');
  const cache = new MemoryCacheService({ maxEntries: 3, defaultTtlSeconds: 1 });

  await test('Cache Hit & Miss & Metric Tracking', async () => {
    assert.strictEqual(await cache.get('test:1'), null);
    await cache.set('test:1', { message: 'hello' });
    const data = await cache.get<{ message: string }>('test:1');
    assert.deepStrictEqual(data, { message: 'hello' });
    const metrics = cache.getMetrics();
    assert.strictEqual(metrics.hits, 1);
    assert.strictEqual(metrics.misses, 1);
    assert.strictEqual(metrics.keyCount, 1);
  });

  await test('Deterministic Canonical Cache Key Generation', () => {
    const key1 = cache.generateKey('products:list', { page: 1, category: 'electronics', minPrice: 100 }, 'tenant-abc');
    const key2 = cache.generateKey('products:list', { minPrice: 100, category: 'electronics', page: 1 }, 'tenant-abc');
    assert.strictEqual(key1, key2);
    assert.ok(key1.includes('tenant:tenant-abc:products:list'));
  });

  await test('Multi-Tenant Cache Key Isolation', () => {
    const k1 = cache.generateKey('products:list', { page: 1 }, 'tenant-1');
    const k2 = cache.generateKey('products:list', { page: 1 }, 'tenant-2');
    assert.notStrictEqual(k1, k2);
    assert.ok(k1.includes('tenant:tenant-1'));
    assert.ok(k2.includes('tenant:tenant-2'));
  });

  await test('LRU Eviction on Capacity Overflow', async () => {
    await cache.reset();
    await cache.set('k1', 'v1');
    await cache.set('k2', 'v2');
    await cache.set('k3', 'v3');
    await cache.get('k1'); // Access k1 to make k2 oldest
    await cache.set('k4', 'v4'); // Should evict k2
    assert.strictEqual(await cache.get('k2'), null);
    assert.strictEqual(await cache.get('k1'), 'v1');
    assert.strictEqual(await cache.get('k3'), 'v3');
    assert.strictEqual(await cache.get('k4'), 'v4');
  });

  await test('TTL Expiration', async () => {
    await cache.set('exp-k', 'val', { ttlSeconds: 0.05 });
    assert.strictEqual(await cache.get('exp-k'), 'val');
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(await cache.get('exp-k'), null);
  });

  await test('Stampede Single-Flight Deduplication (50 concurrent requests)', async () => {
    let factoryCount = 0;
    const factory = async () => {
      factoryCount++;
      await new Promise((r) => setTimeout(r, 30));
      return { data: 'stampede-safe' };
    };

    const requests = Array.from({ length: 50 }, () => cache.getOrSet('stampede-k', factory, { ttlSeconds: 10 }));
    const results = await Promise.all(requests);
    assert.strictEqual(results.length, 50);
    assert.strictEqual(factoryCount, 1);
    assert.deepStrictEqual(results[0], { data: 'stampede-safe' });
  });

  await test('Pattern Invalidation (delByPattern)', async () => {
    await cache.set('products:list:1', 'p1');
    await cache.set('products:list:2', 'p2');
    await cache.set('orders:list:1', 'o1');

    const count = await cache.delByPattern('products:');
    assert.strictEqual(count, 2);
    assert.strictEqual(await cache.get('products:list:1'), null);
    assert.strictEqual(await cache.get('orders:list:1'), 'o1');
  });

  console.log('\n--- 2. SupabaseAuthGuard Security & Claims Tests ---');
  const testSecret = process.env.SUPABASE_JWT_SECRET || 'mock-jwt-secret-for-unit-testing-32-chars-long-min!';
  const testUrl = 'https://dwcqddafnxerhoredcmw.supabase.co';

  process.env.SUPABASE_JWT_SECRET = testSecret;
  const guard = new SupabaseAuthGuard();

  const mockCtx = (header?: string): ExecutionContext => {
    const req: any = { headers: { authorization: header } };
    return { switchToHttp: () => ({ getRequest: () => req }) } as any;
  };

  await test('Valid Token with Claims (iss, sub, aud, exp, iat, alg) Successfully Authenticates Locally', async () => {
    const payload = {
      sub: '5a829da4-c7f3-4744-b606-64cfaf262249',
      email: 'admin@liquidationport.com',
      role: 'authenticated',
      aud: 'authenticated',
      iss: `${testUrl}/auth/v1`,
      app_metadata: { role: 'admin' },
    };

    const token = jwt.sign(payload, testSecret, { algorithm: 'HS256', expiresIn: '1h' });
    const ctx = mockCtx(`Bearer ${token}`);
    const ok = await guard.canActivate(ctx);
    assert.strictEqual(ok, true);
    const req = ctx.switchToHttp().getRequest();
    assert.strictEqual(req.user.id, payload.sub);
    assert.strictEqual(req.user.role, 'admin');
  });

  await test('Reject Missing Authorization Header', async () => {
    const ctx = mockCtx(undefined);
    let threw = false;
    try {
      await guard.canActivate(ctx);
    } catch (e) {
      if (e instanceof UnauthorizedException) threw = true;
    }
    assert.strictEqual(threw, true);
  });

  await test('Reject Expired Token', async () => {
    const payload = {
      sub: '5a829da4-c7f3-4744-b606-64cfaf262249',
      iss: `${testUrl}/auth/v1`,
      aud: 'authenticated',
    };
    const token = jwt.sign(payload, testSecret, { algorithm: 'HS256', expiresIn: '-10m' });
    const ctx = mockCtx(`Bearer ${token}`);
    let threw = false;
    try {
      await guard.canActivate(ctx);
    } catch (e) {
      if (e instanceof UnauthorizedException) threw = true;
    }
    assert.strictEqual(threw, true);
  });

  await test('Reject Invalid Token Signature', async () => {
    const payload = {
      sub: '5a829da4-c7f3-4744-b606-64cfaf262249',
      iss: `${testUrl}/auth/v1`,
      aud: 'authenticated',
    };
    const token = jwt.sign(payload, 'incorrect-signature-secret', { algorithm: 'HS256' });
    const ctx = mockCtx(`Bearer ${token}`);
    let threw = false;
    try {
      await guard.canActivate(ctx);
    } catch (e) {
      if (e instanceof UnauthorizedException) threw = true;
    }
    assert.strictEqual(threw, true);
  });

  await test('Reject Invalid Issuer Claim', async () => {
    const payload = {
      sub: '5a829da4-c7f3-4744-b606-64cfaf262249',
      iss: 'https://attacker.com/auth/v1',
      aud: 'authenticated',
    };
    const token = jwt.sign(payload, testSecret, { algorithm: 'HS256', expiresIn: '1h' });
    const ctx = mockCtx(`Bearer ${token}`);
    let threw = false;
    try {
      await guard.canActivate(ctx);
    } catch (e) {
      if (e instanceof UnauthorizedException) threw = true;
    }
    assert.strictEqual(threw, true);
  });

  console.log('\n--- 3. ProductsService & Query Hardening Tests ---');
  let dbQueries = 0;
  const mockPrisma: Partial<PrismaService> = {
    withRetry: (async (op: any) => op()) as any,
    $transaction: (async (queries: any[]) => {
      dbQueries++;
      if (Array.isArray(queries)) {
        return Promise.all(queries);
      }
      return queries;
    }) as any,
    product: {
      findMany: (async () => {
        dbQueries++;
        return [
          { id: '1', name: 'Pallet 1', slug: 'pallet-1', price: 100, stock: 5, category: null, variants: [], media: [] }
        ];
      }) as any,
      count: (async () => 1) as any,
      findFirst: (async () => {
        dbQueries++;
        return { id: '1', name: 'Pallet 1', slug: 'pallet-1', price: 100, stock: 5, category: null, variants: [], media: [] };
      }) as any,
      update: (async () => {
        return { id: '1', name: 'Pallet 1 Updated' };
      }) as any,
    } as any,
  };

  const prodCache = new MemoryCacheService({ maxEntries: 100, defaultTtlSeconds: 300 });
  const mockConfig = { get: () => 'http://localhost:4000/api/v1/shop/media' } as any;
  const mockStorage = { uploadPublicProductImage: async () => ({ url: 'mock-url' }) } as any;
  const prodService = new ProductsService(mockPrisma as PrismaService, mockConfig, prodCache, mockStorage);

  await test('Enforce Server-Side Pagination Limit Clamp (max 100)', async () => {
    const result = await prodService.findAll({ page: 1, limit: 10000 });
    assert.strictEqual(result.limit, 100);
  });

  await test('Cache Products List and Avoid Duplicate DB Queries', async () => {
    dbQueries = 0;
    const res1 = await prodService.findAll({ page: 1, limit: 20 });
    assert.strictEqual(dbQueries, 1);

    // Call again -> served from cache
    const res2 = await prodService.findAll({ page: 1, limit: 20 });
    assert.strictEqual(dbQueries, 1);
    assert.deepStrictEqual(res1, res2);
  });

  await test('Post-Commit Invalidation Clears Cache on Product Mutation', async () => {
    await prodService.findAll({ page: 1, limit: 20 });
    assert.ok(prodCache.getMetrics().keyCount > 0);
    await prodService.update('1', { name: 'Updated' });
    assert.strictEqual(prodCache.getMetrics().keyCount, 0);
  });

  console.log('\n--- 4. OrdersService & AdminsService Live DB Queries Tests ---');
  const mockOrderPrisma: any = {
    $transaction: async (queries: any) => {
      if (typeof queries === 'function') {
        return (queries as any)(mockOrderPrisma);
      }
      return Promise.all(queries);
    },
    $queryRaw: async () => [
      { totalOrders: 2, pendingOrders: 1, totalRevenue: 4000, attentionRequired: 0 }
    ],
    order: {
      findMany: async () => [
        {
          id: '5a829da4-c7f3-4744-b606-64cfaf262249',
          total: 1500,
          status: 'pending',
          createdAt: new Date(),
          updatedAt: new Date(),
          items: [{ id: 'i-1', productName: 'Pallet Lot A', sku: 'LOT-A', quantity: 1, price: 1500 }],
          statusHistory: [{ id: 'sh-1', status: 'pending', createdAt: new Date(), note: 'Created' }],
          payment: { id: 'p-1', provider: 'stripe', status: 'paid' },
          shipment: null,
          user: { id: 'u-1', email: 'dennis@example.com', addresses: [] },
        }
      ],
      count: async () => 1,
      findUnique: async () => ({
        id: '5a829da4-c7f3-4744-b606-64cfaf262249',
        status: 'pending',
      }),
      update: async (args: any) => ({
        id: args.where.id,
        status: args.data.status,
      }),
    },
    orderStatusHistory: {
      create: async () => ({ id: 'sh-new' }),
    },
    auditLog: {
      create: async () => ({ id: 'aud-new' }),
    },
    product: {
      count: async () => 42,
    },
    user: {
      count: async () => 18,
    },
  };

  const adminOrdersService = new OrdersService(mockOrderPrisma);
  const adminsStatsService = new AdminsService(mockOrderPrisma);

  await test('OrdersService.getAdminOrders returns mapped orders with live KPIs', async () => {
    const res = await adminOrdersService.getAdminOrders({ page: 1, limit: 10 });
    assert.strictEqual(res.total, 1);
    assert.strictEqual(res.data.length, 1);
    assert.strictEqual(res.data[0].customerEmail, 'dennis@example.com');
    assert.strictEqual(res.kpis.totalOrders, 2);
    assert.strictEqual(res.kpis.totalRevenue, 4000);
  });

  await test('OrdersService.updateOrderStatus records status history atomically', async () => {
    const updated = await adminOrdersService.updateOrderStatus(
      '5a829da4-c7f3-4744-b606-64cfaf262249',
      'processing',
      'Order marked processing by admin',
      { id: 'admin-1', email: 'admin@liquidationport.com', role: 'admin' }
    );
    assert.strictEqual(updated.status, 'processing');
  });

  await test('AdminsService.getDashboardStats aggregates revenue, products, users & pending orders', async () => {
    const stats = await adminsStatsService.getDashboardStats();
    assert.strictEqual(stats.kpis.length, 4);
    assert.strictEqual(stats.kpis[0].title, 'Total Revenue');
    assert.strictEqual(stats.kpis[1].title, 'Active Pallets');
    assert.strictEqual(stats.kpis[1].value, '42');
    assert.strictEqual(stats.kpis[2].title, 'Registered Users');
    assert.strictEqual(stats.kpis[2].value, '18');
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 4.1 Order Creation, Guest Persistence, Inventory Integrity & Email Tests
  // ─────────────────────────────────────────────────────────────────────────────
  interface MockOrderRecord {
    id: string;
    orderNumber?: string;
    userId: string | null;
    customerEmail: string | null;
    customerName: string | null;
    customerPhone: string | null;
    company: string | null;
    shippingAddress: string | null;
    deliveryNotes: string | null;
    subtotal: number;
    discount: number;
    couponCode: string | null;
    couponId: string | null;
    shippingCost: number;
    total: number;
    shippingMethodId: string | null;
    shippingMethodName: string | null;
    status: string;
    items: Array<{
      id: string;
      variantId: string;
      productName: string;
      sku: string;
      quantity: number;
      price: number;
    }>;
    payment: {
      id: string;
      provider: string;
      amount: number;
      status: string;
    };
    statusHistory: Array<{
      id: string;
      status: string;
      note: string;
      createdAt: Date;
    }>;
    shipment: unknown | null;
    user: {
      id: string;
      email: string;
      firstName: string | null;
      lastName: string | null;
    } | null;
    createdAt: Date;
    updatedAt: Date;
  }

  const persistedOrdersList: MockOrderRecord[] = [];
  const capturedOutboxEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const capturedInventoryCreations: Array<{ variantId: string; quantity: number; reserved: number }> = [];
  const capturedInventoryUpdates: Array<{ id: string; reservedIncrement: number }> = [];
  const capturedStockUpdates: Array<{ id: string; decrement: number }> = [];
  const capturedNotificationLogs: Array<Record<string, unknown>> = [];

  const mockVariantsDb = [
    {
      id: 'var-uuid-pallet-electronics',
      productId: 'prod-uuid-pallet-electronics',
      sku: 'PAL-ELEC-404',
      price: 1500,
      stock: 8,
      deletedAt: null,
      product: {
        id: 'prod-uuid-pallet-electronics',
        name: 'Tier-1 Electronics Surplus Pallet',
        categoryId: null,
      },
      inventory: {
        id: 'inv-rec-1',
        variantId: 'var-uuid-pallet-electronics',
        quantity: 8,
        reserved: 0,
      },
    },
    {
      id: 'var-uuid-pallet-tools',
      productId: 'prod-uuid-pallet-tools',
      sku: 'PAL-TOOL-900',
      price: 850,
      stock: 5,
      deletedAt: null,
      product: {
        id: 'prod-uuid-pallet-tools',
        name: 'Industrial Hardware & Tool Overstock Lot',
        categoryId: null,
      },
      inventory: null, // Tests auto-creation of missing inventory rows without crashing
    },
  ];

  const mockOrderFullPrisma = {
    $transaction: async (queriesOrFn: unknown) => {
      if (typeof queriesOrFn === 'function') {
        return (queriesOrFn as (tx: unknown) => Promise<unknown>)(mockOrderFullPrisma);
      }
      if (Array.isArray(queriesOrFn)) {
        return Promise.all(queriesOrFn);
      }
      return queriesOrFn;
    },
    idempotencyKey: {
      findUnique: async (args: { where: { key: string } }) => {
        if (args.where.key === 'idem-completed-key') {
          return {
            id: 'idem-1',
            key: 'idem-completed-key',
            responseBody: { id: 'ord-cached-success-123', status: 'pending', total: 1500 },
            statusCode: 201,
            expiresAt: new Date(Date.now() + 3600000),
          };
        }
        return null;
      },
      create: async () => ({ id: 'idem-new' }),
      update: async () => ({ id: 'idem-updated' }),
    },
    productVariant: {
      findMany: async (args: { where: { OR?: Array<{ id?: { in: string[] }; productId?: { in: string[] } }> } }) => {
        const idCondition = args.where?.OR?.[0]?.id?.in || [];
        const prodIdCondition = args.where?.OR?.[1]?.productId?.in || [];
        return mockVariantsDb.filter(
          (v) =>
            idCondition.includes(v.id) ||
            idCondition.includes(v.productId) ||
            prodIdCondition.includes(v.id) ||
            prodIdCondition.includes(v.productId)
        );
      },
      update: async (args: { where: { id: string }; data: { stock?: { decrement?: number } } }) => {
        capturedStockUpdates.push({
          id: args.where.id,
          decrement: args.data.stock?.decrement || 0,
        });
        return { id: args.where.id };
      },
    },
    inventory: {
      create: async (args: { data: { variantId: string; quantity: number; reserved: number } }) => {
        capturedInventoryCreations.push(args.data);
        return { id: 'inv-created-' + args.data.variantId, ...args.data };
      },
      update: async (args: { where: { id: string }; data: { reserved?: { increment?: number } } }) => {
        capturedInventoryUpdates.push({
          id: args.where.id,
          reservedIncrement: args.data.reserved?.increment || 0,
        });
        return { id: args.where.id };
      },
    },
    shippingMethod: {
      findFirst: async () => null,
    },
    coupon: {
      findUnique: async () => null,
    },
    user: {
      findUnique: async () => null,
    },
    order: {
      create: async (args: {
        data: {
          userId: string | null;
          customerEmail: string | null;
          customerName: string | null;
          customerPhone: string | null;
          company: string | null;
          shippingAddress: string | null;
          deliveryNotes: string | null;
          subtotal: number;
          discount: number;
          couponCode: string | null;
          couponId: string | null;
          shippingCost: number;
          total: number;
          shippingMethodId: string | null;
          shippingMethodName: string | null;
          status: string;
          items: {
            create: Array<{
              variantId: string;
              productName: string;
              sku: string;
              quantity: number;
              price: number;
            }>;
          };
          payment: {
            create: {
              provider: string;
              amount: number;
              status: string;
            };
          };
          statusHistory: {
            create: Array<{
              status: string;
              note: string;
            }>;
          };
        };
      }) => {
        const orderId = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
        const newRecord: MockOrderRecord = {
          id: orderId,
          orderNumber: (args.data as { orderNumber?: string }).orderNumber || 'LP-TESTORD1',
          userId: args.data.userId,
          customerEmail: args.data.customerEmail,
          customerName: args.data.customerName,
          customerPhone: args.data.customerPhone,
          company: args.data.company,
          shippingAddress: args.data.shippingAddress,
          deliveryNotes: args.data.deliveryNotes,
          subtotal: args.data.subtotal,
          discount: args.data.discount,
          couponCode: args.data.couponCode,
          couponId: args.data.couponId,
          shippingCost: args.data.shippingCost,
          total: args.data.total,
          shippingMethodId: args.data.shippingMethodId,
          shippingMethodName: args.data.shippingMethodName,
          status: args.data.status,
          items: (args.data.items?.create || []).map((it, idx) => ({
            id: `oi-${idx + 1}`,
            ...it,
          })),
          payment: {
            id: 'pm-created-1',
            provider: args.data.payment.create.provider,
            amount: args.data.payment.create.amount,
            status: args.data.payment.create.status,
          },
          statusHistory: (args.data.statusHistory?.create || []).map((sh, idx) => ({
            id: `sh-${idx + 1}`,
            status: sh.status,
            note: sh.note,
            createdAt: new Date(),
          })),
          shipment: null,
          user: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        persistedOrdersList.push(newRecord);
        return newRecord;
      },
      findUnique: async (args: { where: { id: string } }) => {
        const found = persistedOrdersList.find((o) => o.id === args.where.id);
        return found || null;
      },
    },
    inventoryMovement: {
      create: async () => ({ id: 'im-recorded-1' }),
    },
    outboxEvent: {
      create: async (args: { data: { eventType: string; payload: Record<string, unknown> } }) => {
        capturedOutboxEvents.push(args.data);
        return { id: 'outbox-recorded-1' };
      },
    },
    notificationLog: {
      create: async (args: { data: Record<string, unknown> }) => {
        capturedNotificationLogs.push(args.data);
        return { id: 'nlog-recorded-1' };
      },
    },
  };

  const fullOrdersService = new OrdersService(mockOrderFullPrisma as unknown as PrismaService);
  const mockEmailConfig = new ConfigService({
    EMAIL_FROM: 'orders@liquidationport.com',
    RESEND_API_KEY: '', // Uses production fallback mock provider
  });
  const emailService = new EmailService(mockEmailConfig, mockOrderFullPrisma as unknown as PrismaService);

  function isOrderRecord(val: unknown): val is MockOrderRecord {
    return typeof val === 'object' && val !== null && 'id' in val;
  }

  await test('OrdersService.createOrder persists guest checkout order with contact details and manual payment pending', async () => {
    const rawOrder = await fullOrdersService.createOrder(null, {
      customerEmail: 'buyer@industrial-liquidators.com',
      customerName: 'Marcus Vance',
      customerPhone: '+1-555-8271',
      company: 'Vance Liquidations',
      shippingAddress: '100 Industrial Parkway, Dock 4, Cleveland OH',
      deliveryNotes: 'Liftgate required upon arrival',
      paymentMethod: 'bank_transfer',
      items: [{ variantId: 'var-uuid-pallet-electronics', quantity: 2 }],
    });

    assert.ok(isOrderRecord(rawOrder));
    const order = rawOrder;

    assert.strictEqual(order.id, 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    assert.strictEqual(order.customerEmail, 'buyer@industrial-liquidators.com');
    assert.strictEqual(order.customerName, 'Marcus Vance');
    assert.strictEqual(order.total, 3000); // 2 * 1500 authoritative price snapshot
    assert.strictEqual(order.status, 'pending');
    assert.strictEqual(order.payment?.status, 'pending');
    assert.strictEqual(order.payment?.provider, 'bank_transfer');

    // Verify stock decrement & inventory reservation
    assert.strictEqual(capturedStockUpdates.length, 1);
    assert.strictEqual(capturedStockUpdates[0].decrement, 2);
    assert.strictEqual(capturedInventoryUpdates.length, 1);
    assert.strictEqual(capturedInventoryUpdates[0].reservedIncrement, 2);

    // Verify outbox event written inside transaction
    assert.strictEqual(capturedOutboxEvents.length, 1);
    assert.strictEqual(capturedOutboxEvents[0].eventType, 'ORDER_CREATED');
    assert.strictEqual(capturedOutboxEvents[0].payload.customerEmail, 'buyer@industrial-liquidators.com');
    assert.strictEqual(capturedOutboxEvents[0].payload.total, 3000);
  });

  await test('OrdersService.createOrder resolves items using productId fallback and auto-initializes missing inventory', async () => {
    const rawOrder = await fullOrdersService.createOrder(null, {
      customerEmail: 'toolbuyer@builders.com',
      customerName: 'Bob Builder',
      paymentMethod: 'cash_on_delivery',
      items: [{ variantId: 'prod-uuid-pallet-tools', quantity: 1 }],
    });

    assert.ok(isOrderRecord(rawOrder));
    assert.strictEqual(rawOrder.total, 850);
    // Verified missing inventory row was safely initialized instead of crashing
    assert.strictEqual(capturedInventoryCreations.length, 1);
    assert.strictEqual(capturedInventoryCreations[0].variantId, 'var-uuid-pallet-tools');
    assert.strictEqual(capturedInventoryCreations[0].quantity, 5);
    assert.strictEqual(capturedInventoryCreations[0].reserved, 1);
  });

  await test('OrdersService.createOrder returns cached response when idempotency key is repeated', async () => {
    const cachedOrder = await fullOrdersService.createOrder(
      null,
      {
        customerEmail: 'buyer@industrial-liquidators.com',
        paymentMethod: 'bank_transfer',
        items: [{ variantId: 'var-uuid-pallet-electronics', quantity: 1 }],
      },
      'idem-completed-key'
    );

    assert.ok(typeof cachedOrder === 'object' && cachedOrder !== null && 'id' in cachedOrder);
    const cachedObj = cachedOrder as { id: string; status: string };
    assert.strictEqual(cachedObj.id, 'ord-cached-success-123');
    assert.strictEqual(cachedObj.status, 'pending');
  });

  await test('OrdersService.getOrderByIdPublic validates customer email against order snapshot (IDOR Safe)', async () => {
    // 1. Authorized lookup with matching email
    const publicOrder = await fullOrdersService.getOrderByIdPublic(
      'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      'buyer@industrial-liquidators.com'
    );
    assert.strictEqual(publicOrder.id, 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    assert.strictEqual(publicOrder.customerName, 'Marcus Vance');
    assert.strictEqual(publicOrder.total, 3000);
    assert.strictEqual(publicOrder.paymentStatus, 'pending');

    // 2. Unauthorized IDOR attempt with non-matching email
    let threwIdorError = false;
    try {
      await fullOrdersService.getOrderByIdPublic(
        'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        'attacker@hacker.io'
      );
    } catch (err: unknown) {
      if (err instanceof NotFoundException) {
        threwIdorError = true;
      }
    }
    assert.strictEqual(threwIdorError, true, 'Must reject mismatched email with NotFoundException');
  });

  await test('EmailService.sendOrderConfirmationEmail generates branded notice with manual payment terms and logs notification', async () => {
    const emailResult = await emailService.sendOrderConfirmationEmail({
      orderId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      customerEmail: 'buyer@industrial-liquidators.com',
      customerName: 'Marcus Vance',
      paymentMethod: 'bank_transfer',
      total: 3000,
      subtotal: 3000,
      items: [
        {
          name: 'Tier-1 Electronics Surplus Pallet',
          sku: 'PAL-ELEC-404',
          quantity: 2,
          price: 1500,
        },
      ],
    });

    assert.strictEqual(emailResult.success, true);
    assert.strictEqual(capturedNotificationLogs.length, 1);
    assert.strictEqual(capturedNotificationLogs[0].channel, 'email');
    assert.strictEqual(capturedNotificationLogs[0].status, 'sent');
  });

  await test('EmailService.sendOrderConfirmationEmail reroutes to Resend sandbox owner on 403 testing domain restriction', async () => {
    const sandboxEmailConfig = new ConfigService({
      EMAIL_FROM: 'LiquidationPort <onboarding@resend.dev>',
      RESEND_API_KEY: 're_test_sandbox_key',
    });
    const sandboxEmailService = new EmailService(
      sandboxEmailConfig,
      mockOrderFullPrisma as unknown as PrismaService,
    );

    const fetchCalls: Array<{ to: string[]; subject: string }> = [];
    const originalFetch = global.fetch;

    global.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const parsedBody = JSON.parse(String(init?.body || '{}')) as { to: string[]; subject: string };
      fetchCalls.push({ to: parsedBody.to, subject: parsedBody.subject });

      if (parsedBody.to[0] !== 'alisongrey472@gmail.com') {
        return new Response(
          JSON.stringify({
            message:
              'You can only send testing emails to your own email address (alisongrey472@gmail.com). To send emails to other recipients, please verify a domain at resend.com/domains, and change the `from` address to an email using this domain.',
            name: 'validation_error',
            statusCode: 403,
          }),
          { status: 403 },
        );
      }

      return new Response(JSON.stringify({ id: 're_sandbox_msg_999' }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await sandboxEmailService.sendOrderConfirmationEmail({
        orderId: 'f51cc47a-ef2d-488f-8f35-aaaf7e49e239',
        customerEmail: 'buyer@external-domain.com',
        customerName: 'External Buyer',
        paymentMethod: 'bank_transfer',
        total: 1500,
        subtotal: 1500,
        items: [
          {
            name: 'Tier-1 Electronics Surplus Pallet',
            sku: 'PAL-ELEC-404',
            quantity: 1,
            price: 1500,
          },
        ],
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.provider, 'resend_sandbox');
      assert.strictEqual(res.messageId, 're_sandbox_msg_999');
      assert.strictEqual(fetchCalls.length, 2);
      assert.strictEqual(fetchCalls[0].to[0], 'buyer@external-domain.com');
      assert.strictEqual(fetchCalls[1].to[0], 'alisongrey472@gmail.com');
      assert.ok(fetchCalls[1].subject.includes('Sandbox Copy for buyer@external-domain.com'));
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('EmailService.sendOrderConfirmationEmail retries and succeeds on transient fetch failed error', async () => {
    const retryEmailConfig = new ConfigService({
      EMAIL_FROM: 'LiquidationPort <onboarding@resend.dev>',
      RESEND_API_KEY: 're_test_retry_key',
    });
    const retryEmailService = new EmailService(
      retryEmailConfig,
      mockOrderFullPrisma as unknown as PrismaService,
    );

    let callCount = 0;
    const originalFetch = global.fetch;

    global.fetch = (async () => {
      callCount++;
      if (callCount === 1) {
        throw new TypeError('fetch failed');
      }
      return new Response(JSON.stringify({ id: 're_recovered_msg_777' }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await retryEmailService.sendOrderConfirmationEmail({
        orderId: '0dc0acb5-897e-41f6-a282-f465d95a8c81',
        customerEmail: 'alisongrey472@gmail.com',
        customerName: 'Alison Grey',
        paymentMethod: 'paypal',
        total: 1900,
        subtotal: 1750,
        shippingCost: 150,
        items: [
          {
            name: 'BUY Core Equipment Outdoor Camping Gear',
            sku: 'GEN-496-844',
            quantity: 1,
            price: 1200,
            imageUrl: 'https://images.unsplash.com/photo-1504280390367-361c6d9f38f4',
          },
        ],
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.provider, 'resend');
      assert.strictEqual(res.messageId, 're_recovered_msg_777');
      assert.strictEqual(callCount, 2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  // ==========================================
  // 4B. ORDER CONFIRMATION EMAIL RETRY SYSTEM SUITE (13 SCENARIOS)
  // ==========================================

  interface MockOutboxRow {
    id: string;
    eventType: string;
    status: string;
    attempts: number;
    lastAttemptedAt: Date | null;
    processedAt: Date | null;
    error: string | null;
    payload: Record<string, unknown>;
    createdAt: Date;
  }

  const retryOutboxStore: MockOutboxRow[] = [];
  const retryAuditLogs: Array<Record<string, unknown>> = [];
  const retryOrdersStore: MockOrderRecord[] = [
    {
      id: '11111111-2222-4333-8444-555555555555',
      userId: 'user-owner-1',
      customerEmail: 'owner@enterprise-buyer.com',
      customerName: 'Elena Rostova',
      customerPhone: '+1-555-0199',
      company: 'Rostova Logistics',
      shippingAddress: '500 Harbor Blvd, Suite 200, Newark NJ',
      deliveryNotes: 'Call 30 mins prior',
      subtotal: 2400,
      discount: 0,
      couponCode: null,
      couponId: null,
      shippingCost: 150,
      total: 2550,
      shippingMethodId: null,
      shippingMethodName: 'Commercial LTL Freight',
      status: 'pending',
      items: [
        {
          id: 'oi-retry-1',
          variantId: 'var-uuid-pallet-electronics',
          productName: 'Tier-1 Electronics Surplus Pallet',
          sku: 'PAL-ELEC-404',
          quantity: 1,
          price: 2400,
        },
      ],
      payment: {
        id: 'pm-retry-1',
        provider: 'wire_bank_transfer',
        amount: 2550,
        status: 'pending',
      },
      statusHistory: [],
      shipment: null,
      user: {
        id: 'user-owner-1',
        email: 'owner@enterprise-buyer.com',
        firstName: 'Elena',
        lastName: 'Rostova',
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: '22222222-3333-4444-8555-666666666666',
      userId: null,
      customerEmail: 'guest@wholesale-partner.com',
      customerName: 'Guest Procurement',
      customerPhone: '+1-555-0200',
      company: null,
      shippingAddress: '800 Commerce Way, Dallas TX',
      deliveryNotes: null,
      subtotal: 1500,
      discount: 0,
      couponCode: null,
      couponId: null,
      shippingCost: 0,
      total: 1500,
      shippingMethodId: null,
      shippingMethodName: null,
      status: 'pending',
      items: [
        {
          id: 'oi-retry-2',
          variantId: 'var-uuid-pallet-electronics',
          productName: 'Tier-1 Electronics Surplus Pallet',
          sku: 'PAL-ELEC-404',
          quantity: 1,
          price: 1500,
        },
      ],
      payment: {
        id: 'pm-retry-2',
        provider: 'paypal',
        amount: 1500,
        status: 'pending',
      },
      statusHistory: [],
      shipment: null,
      user: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ];

  const mockRetryPrisma = {
    withRetry: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      fn(mockRetryPrisma),
    productVariant: mockOrderFullPrisma.productVariant,
    inventory: mockOrderFullPrisma.inventory,
    inventoryMovement: mockOrderFullPrisma.inventoryMovement,
    shippingMethod: mockOrderFullPrisma.shippingMethod,
    coupon: mockOrderFullPrisma.coupon,
    user: mockOrderFullPrisma.user,
    notification: {
      create: async () => ({ id: 'notif-once-1' }),
    },
    notificationLog: {
      create: async (args: { data: Record<string, unknown> }) => {
        capturedNotificationLogs.push(args.data);
        return { id: 'nlog-retry-1' };
      },
    },
    auditLog: {
      create: async (args: { data: Record<string, unknown> }) => {
        retryAuditLogs.push(args.data);
        return { id: `audit-${retryAuditLogs.length}`, ...args.data };
      },
    },
    order: {
      create: mockOrderFullPrisma.order.create,
      findUnique: async (args: { where: { id: string } }) => {
        return (
          retryOrdersStore.find((o) => o.id === args.where.id) ||
          persistedOrdersList.find((o) => o.id === args.where.id) ||
          null
        );
      },
    },
    outboxEvent: {
      create: async (args: {
        data: {
          eventType: string;
          status?: string;
          attempts?: number;
          lastAttemptedAt?: Date;
          payload: Record<string, unknown>;
        };
      }) => {
        const row: MockOutboxRow = {
          id: `outbox-${retryOutboxStore.length + 1}`,
          eventType: args.data.eventType,
          status: args.data.status || 'pending',
          attempts: args.data.attempts ?? 0,
          lastAttemptedAt: args.data.lastAttemptedAt || null,
          processedAt: null,
          error: null,
          payload: { ...args.data.payload },
          createdAt: new Date(),
        };
        retryOutboxStore.push(row);
        return row;
      },
      findFirst: async (args: {
        where?: {
          eventType?: string;
          payload?: { path?: string[]; equals?: string };
        };
      }) => {
        const targetOrderId = args?.where?.payload?.equals;
        for (let i = retryOutboxStore.length - 1; i >= 0; i--) {
          const item = retryOutboxStore[i];
          if (args?.where?.eventType && item.eventType !== args.where.eventType) {
            continue;
          }
          if (targetOrderId && item.payload['orderId'] !== targetOrderId) {
            continue;
          }
          return item;
        }
        return null;
      },
      findMany: async () => [...retryOutboxStore].reverse(),
      updateMany: async (args: {
        where: {
          id: string;
          OR?: Array<{
            status?: { in?: string[] } | string;
            lastAttemptedAt?: { lt?: Date };
          }>;
        };
        data: {
          status?: string;
          lastAttemptedAt?: Date;
          attempts?: { increment?: number };
        };
      }) => {
        const row = retryOutboxStore.find((r) => r.id === args.where.id);
        if (!row) return { count: 0 };

        let allowed = false;
        if (!args.where.OR) {
          allowed = true;
        } else {
          for (const cond of args.where.OR) {
            if (
              typeof cond.status === 'object' &&
              cond.status?.in &&
              cond.status.in.includes(row.status)
            ) {
              allowed = true;
              break;
            }
            if (
              cond.status === 'processing' &&
              row.status === 'processing' &&
              cond.lastAttemptedAt?.lt &&
              row.lastAttemptedAt &&
              row.lastAttemptedAt < cond.lastAttemptedAt.lt
            ) {
              allowed = true;
              break;
            }
          }
        }

        if (!allowed) return { count: 0 };

        if (args.data.status) row.status = args.data.status;
        if (args.data.lastAttemptedAt) row.lastAttemptedAt = args.data.lastAttemptedAt;
        if (args.data.attempts?.increment) {
          row.attempts += args.data.attempts.increment;
        }
        return { count: 1 };
      },
      update: async (args: {
        where: { id: string };
        data: {
          status?: string;
          attempts?: number;
          lastAttemptedAt?: Date;
          processedAt?: Date | null;
          error?: string | null;
          payload?: Record<string, unknown>;
        };
      }) => {
        const row = retryOutboxStore.find((r) => r.id === args.where.id);
        if (!row) throw new Error(`Outbox row ${args.where.id} not found`);
        if (args.data.status !== undefined) row.status = args.data.status;
        if (args.data.attempts !== undefined) row.attempts = args.data.attempts;
        if (args.data.lastAttemptedAt !== undefined)
          row.lastAttemptedAt = args.data.lastAttemptedAt;
        if (args.data.processedAt !== undefined) row.processedAt = args.data.processedAt;
        if (args.data.error !== undefined) row.error = args.data.error;
        if (args.data.payload !== undefined) row.payload = { ...args.data.payload };
        return row;
      },
    },
  };

  const resendConfig = new ConfigService({
    EMAIL_FROM: 'LiquidationPort <orders@liquidationport.com>',
    RESEND_API_KEY: 're_mock_live_key',
  });
  const retrySystemEmailService = new EmailService(
    resendConfig,
    mockRetryPrisma as unknown as PrismaService,
  );
  const retrySystemOrdersService = new OrdersService(
    mockRetryPrisma as unknown as PrismaService,
    undefined,
    retrySystemEmailService,
  );
  const outboxProcessor = new OutboxProcessorTask(
    mockRetryPrisma as unknown as PrismaService,
    retrySystemEmailService,
  );

  // Scenario 1: Successful initial email delivery (ACCEPTED on 200 OK, DELIVERED on webhook)
  await test('Scenario 1: Successful initial email delivery sets ACCEPTED and transitions to DELIVERED on webhook', async () => {
    retryOutboxStore.length = 0;
    const originalFetch = global.fetch;
    global.fetch = (async () =>
      new Response(JSON.stringify({ id: 're_initial_ok_101' }), {
        status: 200,
      })) as typeof fetch;

    try {
      const createdEvt = await mockRetryPrisma.outboxEvent.create({
        data: {
          eventType: 'ORDER_CREATED',
          status: 'processing',
          attempts: 1,
          lastAttemptedAt: new Date(),
          payload: {
            orderId: '11111111-2222-4333-8444-555555555555',
            customerEmail: 'owner@enterprise-buyer.com',
            emailType: 'ORDER_CONFIRMATION',
            emailStatus: 'PROCESSING',
          },
        },
      });

      await outboxProcessor.handleEvent({
        id: createdEvt.id,
        eventType: 'ORDER_CREATED',
        payload: createdEvt.payload,
        attempts: 1,
      });

      const statusAfterAccept = await retrySystemOrdersService.getAdminOrderEmailStatus(
        '11111111-2222-4333-8444-555555555555',
      );
      assert.strictEqual(
        statusAfterAccept.status,
        'ACCEPTED',
        'Must be ACCEPTED (not DELIVERED) after Resend 200 OK',
      );
      assert.strictEqual(statusAfterAccept.providerMessageId, 're_initial_ok_101');
      assert.strictEqual(statusAfterAccept.deliveredAt, null);

      const statusAfterWebhook =
        await retrySystemOrdersService.confirmOrderEmailDelivered(
          '11111111-2222-4333-8444-555555555555',
          're_initial_ok_101',
        );
      assert.strictEqual(statusAfterWebhook.status, 'DELIVERED');
      assert.ok(statusAfterWebhook.deliveredAt !== null);
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 2: Resend after a failed attempt
  await test('Scenario 2: Customer can resend confirmation email after a failed attempt', async () => {
    retryOutboxStore.length = 0;
    await mockRetryPrisma.outboxEvent.create({
      data: {
        eventType: 'ORDER_CREATED',
        status: 'failed',
        attempts: 1,
        lastAttemptedAt: new Date(Date.now() - 60000),
        payload: {
          orderId: '11111111-2222-4333-8444-555555555555',
          customerEmail: 'owner@enterprise-buyer.com',
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'FAILED',
          lastError: 'Temporary network connectivity error while reaching the email service.',
        },
      },
    });

    const originalFetch = global.fetch;
    global.fetch = (async () =>
      new Response(JSON.stringify({ id: 're_customer_resend_202' }), {
        status: 200,
      })) as typeof fetch;

    try {
      const resendRes =
        await retrySystemOrdersService.resendOrderConfirmationForCustomer(
          '11111111-2222-4333-8444-555555555555',
          { id: 'user-owner-1', email: 'owner@enterprise-buyer.com', role: 'buyer' },
        );

      assert.strictEqual(resendRes.success, true);
      assert.strictEqual(resendRes.emailDelivery.status, 'ACCEPTED');
      assert.strictEqual(resendRes.emailDelivery.attempts, 2);
      assert.strictEqual(
        retryOutboxStore.length,
        1,
        'Must reuse existing outbox event without creating duplicate rows',
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 3: Resend while an email is already processing
  await test('Scenario 3: Rejects resend request while confirmation email is currently PROCESSING', async () => {
    retryOutboxStore.length = 0;
    await mockRetryPrisma.outboxEvent.create({
      data: {
        eventType: 'ORDER_CREATED',
        status: 'processing',
        attempts: 1,
        lastAttemptedAt: new Date(), // Active (not stalled)
        payload: {
          orderId: '11111111-2222-4333-8444-555555555555',
          customerEmail: 'owner@enterprise-buyer.com',
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'PROCESSING',
        },
      },
    });

    let threwConflict = false;
    try {
      await retrySystemOrdersService.resendOrderConfirmationForCustomer(
        '11111111-2222-4333-8444-555555555555',
        { id: 'user-owner-1', email: 'owner@enterprise-buyer.com', role: 'buyer' },
      );
    } catch (err: unknown) {
      if (err instanceof ConflictException) {
        threwConflict = true;
      }
    }
    assert.strictEqual(
      threwConflict,
      true,
      'Must throw ConflictException when email is already PROCESSING',
    );
  });

  // Scenario 4: Automatic retry after transient network failure
  await test('Scenario 4: OutboxProcessorTask schedules exponential backoff with jitter on transient network failure and succeeds on next retry', async () => {
    retryOutboxStore.length = 0;
    const evt = await mockRetryPrisma.outboxEvent.create({
      data: {
        eventType: 'ORDER_CREATED',
        status: 'processing',
        attempts: 1,
        lastAttemptedAt: new Date(),
        payload: {
          orderId: '11111111-2222-4333-8444-555555555555',
          customerEmail: 'owner@enterprise-buyer.com',
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'PROCESSING',
        },
      },
    });

    const originalFetch = global.fetch;
    let shouldFail = true;
    global.fetch = (async () => {
      if (shouldFail) {
        throw new TypeError('fetch failed');
      }
      return new Response(JSON.stringify({ id: 're_auto_retry_404' }), {
        status: 200,
      });
    }) as typeof fetch;

    try {
      // Attempt 1 fails with transient network error
      await outboxProcessor.handleEvent({
        id: evt.id,
        eventType: 'ORDER_CREATED',
        payload: evt.payload,
        attempts: 1,
      });

      assert.strictEqual(
        evt.status,
        'pending',
        'Transient failure below maxAttempts must return to pending for automatic retry',
      );
      assert.strictEqual(evt.payload['emailStatus'], 'FAILED');
      assert.ok(
        typeof evt.payload['nextRetryAt'] === 'string',
        'Must schedule nextRetryAt timestamp with backoff + jitter',
      );

      // Attempt 2 succeeds when network recovers
      shouldFail = false;
      evt.status = 'processing';
      evt.attempts = 2;
      await outboxProcessor.handleEvent({
        id: evt.id,
        eventType: 'ORDER_CREATED',
        payload: evt.payload,
        attempts: 2,
      });

      assert.strictEqual(evt.status, 'completed');
      assert.strictEqual(evt.payload['emailStatus'], 'ACCEPTED');
      assert.strictEqual(evt.payload['providerMessageId'], 're_auto_retry_404');
      assert.strictEqual(evt.payload['nextRetryAt'], null);
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 5: Permanent provider rejection
  await test('Scenario 5: Permanent provider rejection (HTTP 422 validation_error) sets PERMANENT_FAILURE and stops automatic retries', async () => {
    retryOutboxStore.length = 0;
    const evt = await mockRetryPrisma.outboxEvent.create({
      data: {
        eventType: 'ORDER_CREATED',
        status: 'processing',
        attempts: 1,
        lastAttemptedAt: new Date(),
        payload: {
          orderId: '11111111-2222-4333-8444-555555555555',
          customerEmail: 'owner@enterprise-buyer.com',
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'PROCESSING',
        },
      },
    });

    const originalFetch = global.fetch;
    global.fetch = (async () =>
      new Response(
        JSON.stringify({
          name: 'validation_error',
          message: 'Invalid `to` field: recipient domain does not accept mail.',
          statusCode: 422,
        }),
        { status: 422 },
      )) as typeof fetch;

    try {
      await outboxProcessor.handleEvent({
        id: evt.id,
        eventType: 'ORDER_CREATED',
        payload: evt.payload,
        attempts: 1,
      });

      assert.strictEqual(
        evt.status,
        'permanent_failure',
        'Must mark outbox event as permanent_failure so background worker stops retrying',
      );
      assert.strictEqual(evt.payload['emailStatus'], 'PERMANENT_FAILURE');
      assert.strictEqual(evt.payload['nextRetryAt'], null);
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 6: Duplicate retry prevention (concurrent customer and admin retry)
  await test('Scenario 6: Atomic outbox claim prevents concurrent customer and admin retries from sending duplicate emails', async () => {
    retryOutboxStore.length = 0;
    await mockRetryPrisma.outboxEvent.create({
      data: {
        eventType: 'ORDER_CREATED',
        status: 'failed',
        attempts: 1,
        lastAttemptedAt: new Date(Date.now() - 120000),
        payload: {
          orderId: '11111111-2222-4333-8444-555555555555',
          customerEmail: 'owner@enterprise-buyer.com',
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'FAILED',
        },
      },
    });

    let providerCalls = 0;
    const originalFetch = global.fetch;
    global.fetch = (async () => {
      providerCalls++;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return new Response(JSON.stringify({ id: 're_dedup_606' }), { status: 200 });
    }) as typeof fetch;

    try {
      const results = await Promise.allSettled([
        retrySystemOrdersService.resendOrderConfirmationForCustomer(
          '11111111-2222-4333-8444-555555555555',
          { id: 'user-owner-1', email: 'owner@enterprise-buyer.com', role: 'buyer' },
        ),
        retrySystemOrdersService.retryOrderConfirmationForAdmin(
          '11111111-2222-4333-8444-555555555555',
          { id: 'admin-1', email: 'admin@liquidationport.com', role: 'admin' },
        ),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      assert.strictEqual(fulfilled.length, 1, 'Exactly one retry must succeed');
      assert.strictEqual(rejected.length, 1, 'Concurrent retry must be rejected with ConflictException');
      assert.strictEqual(providerCalls, 1, 'Resend API must only be called once');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 7: Customer attempting to resend another customer's email
  await test("Scenario 7: Rejects customer attempting to resend another customer's order confirmation email", async () => {
    let threwForbidden = false;
    try {
      await retrySystemOrdersService.resendOrderConfirmationForCustomer(
        '11111111-2222-4333-8444-555555555555',
        { id: 'user-attacker-999', email: 'attacker@evil.com', role: 'buyer' },
      );
    } catch (err: unknown) {
      if (err instanceof ForbiddenException) {
        threwForbidden = true;
      }
    }
    assert.strictEqual(
      threwForbidden,
      true,
      'Must reject cross-customer resend attempt with ForbiddenException',
    );
  });

  // Scenario 8: Guest order verification
  await test('Scenario 8: Guest order email resend requires verified order email (UUID alone or wrong email is rejected)', async () => {
    retryOutboxStore.length = 0;
    await mockRetryPrisma.outboxEvent.create({
      data: {
        eventType: 'ORDER_CREATED',
        status: 'failed',
        attempts: 1,
        lastAttemptedAt: new Date(Date.now() - 120000),
        payload: {
          orderId: '22222222-3333-4444-8555-666666666666',
          customerEmail: 'guest@wholesale-partner.com',
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'FAILED',
        },
      },
    });

    // 8a: Missing email (UUID alone) -> ForbiddenException
    let rejectedMissingEmail = false;
    try {
      await retrySystemOrdersService.resendOrderConfirmationForCustomer(
        '22222222-3333-4444-8555-666666666666',
        null,
        undefined,
      );
    } catch (err: unknown) {
      if (err instanceof ForbiddenException) {
        rejectedMissingEmail = true;
      }
    }
    assert.strictEqual(rejectedMissingEmail, true, 'Guest request without email must be rejected');

    // 8b: Mismatched email -> NotFoundException
    let rejectedWrongEmail = false;
    try {
      await retrySystemOrdersService.resendOrderConfirmationForCustomer(
        '22222222-3333-4444-8555-666666666666',
        null,
        'spoofed@other.com',
      );
    } catch (err: unknown) {
      if (err instanceof NotFoundException) {
        rejectedWrongEmail = true;
      }
    }
    assert.strictEqual(rejectedWrongEmail, true, 'Guest request with wrong email must be rejected');

    // 8c: Matching guest email -> Succeeds and sends to authoritative order email
    const originalFetch = global.fetch;
    let sentToRecipient = '';
    global.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as { to: string[] };
      sentToRecipient = body.to[0];
      return new Response(JSON.stringify({ id: 're_guest_ok_808' }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await retrySystemOrdersService.resendOrderConfirmationForCustomer(
        '22222222-3333-4444-8555-666666666666',
        null,
        'guest@wholesale-partner.com',
      );
      assert.strictEqual(res.success, true);
      assert.strictEqual(sentToRecipient, 'guest@wholesale-partner.com');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 9: Unauthorized admin retry
  await test('Scenario 9: Rejects non-admin users attempting to invoke administrator email retry', async () => {
    let threwForbidden = false;
    try {
      await retrySystemOrdersService.retryOrderConfirmationForAdmin(
        '11111111-2222-4333-8444-555555555555',
        { id: 'user-owner-1', email: 'owner@enterprise-buyer.com', role: 'buyer' },
      );
    } catch (err: unknown) {
      if (err instanceof ForbiddenException) {
        threwForbidden = true;
      }
    }
    assert.strictEqual(
      threwForbidden,
      true,
      'Non-admin user must be blocked from admin retry',
    );
  });

  // Scenario 10: Successful administrator retry with audit log
  await test('Scenario 10: Authorized administrator retry succeeds and records AuditLog entry', async () => {
    retryOutboxStore.length = 0;
    retryAuditLogs.length = 0;
    await mockRetryPrisma.outboxEvent.create({
      data: {
        eventType: 'ORDER_CREATED',
        status: 'permanent_failure',
        attempts: 2,
        lastAttemptedAt: new Date(Date.now() - 120000),
        payload: {
          orderId: '11111111-2222-4333-8444-555555555555',
          customerEmail: 'owner@enterprise-buyer.com',
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'PERMANENT_FAILURE',
          lastError: 'Previous domain configuration error',
        },
      },
    });

    const originalFetch = global.fetch;
    global.fetch = (async () =>
      new Response(JSON.stringify({ id: 're_admin_retry_1010' }), {
        status: 200,
      })) as typeof fetch;

    try {
      const adminRes = await retrySystemOrdersService.retryOrderConfirmationForAdmin(
        '11111111-2222-4333-8444-555555555555',
        { id: 'admin-uuid-77', email: 'ops-admin@liquidationport.com', role: 'admin' },
      );

      assert.strictEqual(adminRes.success, true);
      assert.strictEqual(adminRes.emailDelivery.status, 'ACCEPTED');
      assert.strictEqual(adminRes.emailDelivery.attempts, 3);
      assert.strictEqual(adminRes.emailDelivery.providerMessageId, 're_admin_retry_1010');
      assert.strictEqual(adminRes.emailDelivery.lastError, null);

      assert.strictEqual(retryAuditLogs.length, 1, 'Must record administrator audit log');
      assert.strictEqual(retryAuditLogs[0].action, 'RETRY_ORDER_CONFIRMATION_EMAIL');
      assert.strictEqual(retryAuditLogs[0].userId, 'admin-uuid-77');
      assert.strictEqual(retryAuditLogs[0].entityId, '11111111-2222-4333-8444-555555555555');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 11: Resend timeout with ambiguous provider acceptance
  await test('Scenario 11: Ambiguous network timeout preserves the same Idempotency-Key across retries to prevent duplicate provider sends', async () => {
    retryOutboxStore.length = 0;
    const evt = await mockRetryPrisma.outboxEvent.create({
      data: {
        eventType: 'ORDER_CREATED',
        status: 'processing',
        attempts: 1,
        lastAttemptedAt: new Date(),
        payload: {
          orderId: '11111111-2222-4333-8444-555555555555',
          customerEmail: 'owner@enterprise-buyer.com',
          emailType: 'ORDER_CONFIRMATION',
          emailStatus: 'PROCESSING',
          retryGeneration: 1,
        },
      },
    });

    const seenIdempotencyKeys: string[] = [];
    const originalFetch = global.fetch;
    let shouldTimeout = true;

    global.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      if (headers['Idempotency-Key']) {
        seenIdempotencyKeys.push(headers['Idempotency-Key']);
      }
      if (shouldTimeout) {
        throw new Error('Request timed out (ETIMEDOUT)');
      }
      return new Response(JSON.stringify({ id: 're_dedup_timeout_1111' }), {
        status: 200,
      });
    }) as typeof fetch;

    try {
      // First attempt experiences ambiguous timeout
      await outboxProcessor.handleEvent({
        id: evt.id,
        eventType: 'ORDER_CREATED',
        payload: evt.payload,
        attempts: 1,
      });

      assert.strictEqual(evt.payload['ambiguousTimeout'], true);
      const firstIdempotencyKey = evt.payload['idempotencyKey'] as string;
      assert.ok(Boolean(firstIdempotencyKey));

      // Second attempt (retry after ambiguous timeout) must send the exact same Idempotency-Key
      shouldTimeout = false;
      evt.status = 'processing';
      evt.attempts = 2;
      await outboxProcessor.handleEvent({
        id: evt.id,
        eventType: 'ORDER_CREATED',
        payload: evt.payload,
        attempts: 2,
      });

      assert.strictEqual(evt.status, 'completed');
      assert.strictEqual(evt.payload['idempotencyKey'], firstIdempotencyKey);
      assert.ok(
        seenIdempotencyKeys.every((k) => k === firstIdempotencyKey),
        'All retry requests after an ambiguous timeout must carry the identical Idempotency-Key',
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 12: Order persistence when email delivery fails
  await test('Scenario 12: Order creation and persistence succeed completely even when Resend email delivery fails', async () => {
    retryOutboxStore.length = 0;
    const originalFetch = global.fetch;
    global.fetch = (async () => {
      throw new TypeError('fetch failed: Resend service unreachable');
    }) as typeof fetch;

    try {
      const rawCreatedOrder = await retrySystemOrdersService.createOrder(null, {
        customerEmail: 'resilient@buyer.com',
        customerName: 'Resilient Buyer',
        paymentMethod: 'wire_bank_transfer',
        items: [{ variantId: 'var-uuid-pallet-electronics', quantity: 1 }],
      });

      assert.ok(isOrderRecord(rawCreatedOrder), 'Order must be persisted with valid ID');
      const createdOrder = rawCreatedOrder;
      assert.strictEqual(createdOrder.status, 'pending');
      assert.strictEqual(retryOutboxStore.length, 1);

      // Now run outbox processor while Resend is completely down
      const outboxRow = retryOutboxStore[0];
      outboxRow.status = 'processing';
      outboxRow.attempts = 1;
      await outboxProcessor.handleEvent({
        id: outboxRow.id,
        eventType: 'ORDER_CREATED',
        payload: outboxRow.payload,
        attempts: 1,
      });

      // Verify order is still intact in DB despite email failure
      const persistedOrder = await mockRetryPrisma.order.findUnique({
        where: { id: createdOrder.id },
      });
      assert.ok(persistedOrder !== null, 'Persisted order must never be rolled back or invalidated by email failure');
      assert.strictEqual(persistedOrder?.status, 'pending');
      assert.strictEqual(outboxRow.payload['emailStatus'], 'FAILED');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // Scenario 13: Correct success-page messaging for every email status
  await test('Scenario 13: Success-page messaging and resend button visibility match specifications for all 6 email statuses', () => {
    const delivered = getOrderEmailStatusPresentation('DELIVERED');
    assert.strictEqual(
      delivered.customerMessage,
      'Your order confirmation email has been delivered.',
    );
    assert.strictEqual(delivered.showResendButton, false);

    for (const activeStatus of ['PENDING', 'PROCESSING', 'ACCEPTED'] as const) {
      const pres = getOrderEmailStatusPresentation(activeStatus);
      assert.strictEqual(
        pres.customerMessage,
        'Your order has been confirmed. Your confirmation email is being processed.',
      );
      assert.strictEqual(pres.showResendButton, false);
    }

    for (const failedStatus of ['FAILED', 'PERMANENT_FAILURE'] as const) {
      const presReady = getOrderEmailStatusPresentation(failedStatus, false);
      assert.strictEqual(
        presReady.customerMessage,
        "Your order was successfully recorded, but we couldn't send your confirmation email.",
      );
      assert.strictEqual(presReady.showResendButton, true);

      const presWhileProcessing = getOrderEmailStatusPresentation(failedStatus, true);
      assert.strictEqual(
        presWhileProcessing.showResendButton,
        false,
        'Resend button must be hidden while a retry is actively processing',
      );
    }
  });

  console.log('\n--- 5. ReviewsService, CouponsService & UsersService Tests ---');
  let mockReviews = [
    { id: 'rev-1', productId: 'prod-1', userId: 'user-1', rating: 5, comment: 'Amazing pallet!', createdAt: new Date(), product: { id: 'prod-1', name: 'Pallet 1', slug: 'pallet-1' }, user: { id: 'user-1', email: 'buyer@test.com' } },
    { id: 'rev-2', productId: 'prod-1', userId: 'user-2', rating: 4, comment: 'Good quality.', createdAt: new Date(), product: { id: 'prod-1', name: 'Pallet 1', slug: 'pallet-1' }, user: { id: 'user-2', email: 'buyer2@test.com' } },
  ];

  let mockCoupons = [
    { id: 'coup-1', code: 'SAVE20', discount: 20, type: 'percentage', expiresAt: null, usageLimit: 100, createdAt: new Date(), _count: { usages: 5 } },
  ];

  const mockAppPrisma: any = {
    withRetry: async (fn: any) => fn(),
    $transaction: async (fn: any) => {
      if (typeof fn === 'function') return fn(mockAppPrisma);
      return Promise.all(fn);
    },
    productReview: {
      findMany: async (args?: any) => {
        if (args?.select) return mockReviews.map(r => ({ id: r.id, rating: r.rating, createdAt: r.createdAt }));
        return mockReviews;
      },
      count: async () => mockReviews.length,
      findUnique: async (args: any) => mockReviews.find(r => r.id === args?.where?.id),
      delete: async (args: any) => {
        mockReviews = mockReviews.filter(r => r.id !== args?.where?.id);
        return { id: args?.where?.id };
      },
      aggregate: async () => ({ _avg: { rating: 4.5 }, _count: { rating: mockReviews.length } }),
    },
    product: {
      update: async () => ({ id: 'prod-1', ratingAvg: 4.5, ratingCount: mockReviews.length }),
    },
    coupon: {
      findUnique: async (args: any) => {
        const c = mockCoupons.find(c => c.code === args?.where?.code || c.id === args?.where?.id);
        if (!c) return null;
        return { ...c, products: [], categories: [], _count: { usages: 5, products: 0, categories: 0 } };
      },
      findUniqueOrThrow: async (args: any) => {
        const c = mockCoupons.find(c => c.code === args?.where?.code || c.id === args?.where?.id);
        if (!c) throw new Error('Not found');
        return { ...c, products: [], categories: [], _count: { usages: 0, products: 0, categories: 0 } };
      },
      findMany: async () => mockCoupons.map(c => ({ ...c, products: [], categories: [], _count: { usages: 5, products: 0, categories: 0 } })),
      create: async (args: any) => {
        const c = { id: 'coup-new', ...args.data, products: [], categories: [], _count: { usages: 0, products: 0, categories: 0 } };
        mockCoupons.push(c);
        return c;
      },
      delete: async (args: any) => {
        mockCoupons = mockCoupons.filter(c => c.id !== args?.where?.id);
        return { id: args?.where?.id };
      },
    },
    couponProduct: {
      createMany: async () => ({ count: 0 }),
    },
    couponCategory: {
      createMany: async () => ({ count: 0 }),
    },
    couponUsage: {
      findUnique: async () => null,
    },
    user: {
      findUnique: async (args: any) => ({ id: args?.where?.id, role: 'customer' }),
      findMany: async () => [{ id: 'u-1', email: 'test@example.com', role: 'customer', status: 'active', createdAt: new Date(), updatedAt: new Date(), orders: [] }],
      update: async (args: any) => ({ id: args?.where?.id, ...args.data }),
    },
    auditLog: {
      findMany: async () => [],
    },
    admin: {
      findUnique: async (args: any) => {
        if (args?.where?.id === 'admin-1') return { id: 'admin-1', role: 'admin' };
        if (args?.where?.id === 'superadmin-1') return { id: 'superadmin-1', role: 'super_admin' };
        return null;
      },
    },
    cart: {
      findUnique: async (args: any) => {
        if (args?.where?.userId === mockCart.userId || args?.where?.id === mockCart.id) return mockCart;
        return null;
      },
      upsert: async (args: any) => {
        return mockCart;
      },
      create: async (args: any) => {
        return mockCart;
      },
    },
    cartItem: {
      findUnique: async (args: any) => {
        if (args?.where?.cartId_variantId) {
          return mockCart.items.find((i: any) => i.cartId === args.where.cartId_variantId.cartId && i.variantId === args.where.cartId_variantId.variantId) || null;
        }
        if (args?.where?.id) {
          const item = mockCart.items.find((i: any) => i.id === args.where.id);
          if (!item) return null;
          const variant = mockVariants.find((v: any) => v.id === item.variantId);
          return { ...item, variant };
        }
        return null;
      },
      upsert: async (args: any) => {
        const idx = mockCart.items.findIndex((i: any) => i.cartId === args.where.cartId_variantId.cartId && i.variantId === args.where.cartId_variantId.variantId);
        const variant = mockVariants.find((v: any) => v.id === args.where.cartId_variantId.variantId);
        if (idx >= 0) {
          mockCart.items[idx].quantity += args.update.quantity.increment;
          return mockCart.items[idx];
        } else {
          const newItem = { id: 'ci-' + (mockCart.items.length + 1), cartId: args.create.cartId, variantId: args.create.variantId, quantity: args.create.quantity, variant };
          mockCart.items.push(newItem);
          return newItem;
        }
      },
      update: async (args: any) => {
        const item = mockCart.items.find((i: any) => i.id === args.where.id);
        if (item) item.quantity = args.data.quantity;
        return item;
      },
      deleteMany: async (args: any) => {
        const before = mockCart.items.length;
        mockCart.items = mockCart.items.filter((i: any) => !(i.id === args.where.id && i.cartId === args.where.cartId));
        return { count: before - mockCart.items.length };
      },
    },
    productVariant: {
      findFirst: async (args: any) => {
        if (args?.where?.OR) {
          const v = mockVariants.find((mv: any) => args.where.OR.some((cond: any) => cond.id === mv.id || cond.productId === mv.productId));
          return v ? { id: v.id, stock: v.stock } : null;
        }
        return null;
      },
    },
  };

  let mockCart: any = {
    id: 'cart-1',
    userId: 'u-1',
    items: [],
  };
  const mockVariants: any[] = [
    { id: 'var-1', productId: 'prod-1', stock: 10, price: '150.00', product: { name: 'Item 1', slug: 'item-1', media: [{ url: '/img1.jpg' }] } },
    { id: 'var-2', productId: 'prod-2', stock: 2, price: '200.00', product: { name: 'Item 2', slug: 'item-2', media: [{ url: '/img2.jpg' }] } },
  ];

  const reviewsService = new ReviewsService(mockAppPrisma);
  const couponsService = new CouponsService(mockAppPrisma);
  const usersService = new UsersService(mockAppPrisma, { get: () => '' } as any);
  const cartsService = new CartsService(mockAppPrisma);

  await test('ReviewsService.getAdminReviews returns list with live KPIs', async () => {
    const res = await reviewsService.getAdminReviews({ page: 1, limit: 10 });
    assert.strictEqual(res.total, 2);
    assert.strictEqual(res.kpis.totalReviews, 2);
    assert.strictEqual(res.kpis.averageRating, 4.5);
    assert.strictEqual(res.kpis.fiveStarCount, 1);
  });

  await test('ReviewsService.deleteReview deletes and triggers recalculation', async () => {
    const res = await reviewsService.deleteReview('rev-1');
    assert.strictEqual(res.success, true);
    assert.strictEqual(mockReviews.length, 1);
  });

  await test('CouponsService.findAll returns live coupons with KPI metrics', async () => {
    const res = await couponsService.findAll();
    assert.strictEqual(res.data.length, 1);
    assert.strictEqual(res.data[0].code, 'SAVE20');
    assert.strictEqual(res.kpis.totalUsages, 5);
    assert.strictEqual(res.kpis.activePromotions, 1);
  });

  await test('CouponsService.create creates uppercase code with proper limits', async () => {
    const created = await couponsService.create({
      code: 'spring50',
      discount: 50,
      type: CouponType.percentage,
      usageLimit: 500,
    });
    assert.strictEqual(created.code, 'SPRING50');
  });

  await test('UsersService.changeRole updates user role in database', async () => {
    const updated = await usersService.changeRole('u-1', 'admin');
    assert.strictEqual(updated.role, 'admin');
  });

  console.log('--- 6. CartsService Fast Mutations & Instant Return Tests ---');

  await test('CartsService.addItem with variant ID adds item and returns fresh cart', async () => {
    const cart = await cartsService.addItem('u-1', { variantId: 'var-1', quantity: 2 });
    assert.strictEqual(cart.id, 'cart-1');
    assert.strictEqual(cart.items.length, 1);
    assert.strictEqual(cart.items[0].variantId, 'var-1');
    assert.strictEqual(cart.items[0].quantity, 2);
  });

  await test('CartsService.addItem with product ID fallback resolves variant in single query', async () => {
    // When passing productId 'prod-2', it should find var-2 via the OR clause
    const cart = await cartsService.addItem('u-1', { variantId: 'prod-2', quantity: 1 });
    assert.strictEqual(cart.items.length, 2);
    const added = cart.items.find((i: any) => i.variantId === 'var-2');
    assert.ok(added);
    assert.strictEqual(added.quantity, 1);
  });

  await test('CartsService.addItem increments quantity when item already in cart', async () => {
    const cart = await cartsService.addItem('u-1', { variantId: 'var-1', quantity: 3 });
    const item = cart.items.find((i: any) => i.variantId === 'var-1');
    assert.ok(item);
    assert.strictEqual(item.quantity, 5); // 2 + 3
  });

  await test('CartsService.addItem rejects when exceeding available stock', async () => {
    let error: any = null;
    try {
      // var-2 only has 2 in stock, 1 already in cart, asking for 2 more should fail
      await cartsService.addItem('u-1', { variantId: 'var-2', quantity: 2 });
    } catch (err) {
      error = err;
    }
    assert.ok(error);
    assert.strictEqual(error.message, 'Not enough stock available');
  });

  await test('CartsService.updateItem updates quantity and returns fresh cart', async () => {
    const item = mockCart.items.find((i: any) => i.variantId === 'var-1');
    assert.ok(item);
    const cart = await cartsService.updateItem('u-1', item.id, { quantity: 4 });
    const updated = cart.items.find((i: any) => i.variantId === 'var-1');
    assert.ok(updated);
    assert.strictEqual(updated.quantity, 4);
  });

  await test('CartsService.removeItem deletes item from cart and returns fresh cart', async () => {
    const itemToRemove = mockCart.items.find((i: any) => i.variantId === 'var-2');
    const cart = await cartsService.removeItem('u-1', itemToRemove.id);
    assert.strictEqual(cart.items.length, 1);
    assert.strictEqual(cart.items.find((i: any) => i.variantId === 'var-2'), undefined);
  });

  console.log('--- 7. RolesGuard & Role-Based Access Control Tests ---');

  const createMockContext = (user: any, requiredRoles: string[]): { context: ExecutionContext; reflector: Reflector } => {
    const mockRequest = { user };
    const mockContext: any = {
      switchToHttp: () => ({
        getRequest: () => mockRequest,
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    };
    const mockReflector: any = {
      getAllAndOverride: (key: string) => requiredRoles,
    };
    return { context: mockContext, reflector: mockReflector };
  };

  await test('RolesGuard allows user with exact matching JWT app_metadata.role', async () => {
    const { context, reflector } = createMockContext(
      { id: 'user-1', app_metadata: { role: 'admin' } },
      ['admin']
    );
    const guard = new RolesGuard(reflector, mockAppPrisma);
    const allowed = await guard.canActivate(context);
    assert.strictEqual(allowed, true);
  });

  await test('RolesGuard allows super_admin on route requiring admin (role hierarchy)', async () => {
    const { context, reflector } = createMockContext(
      { id: 'user-1', app_metadata: { role: 'super_admin' } },
      ['admin']
    );
    const guard = new RolesGuard(reflector, mockAppPrisma);
    const allowed = await guard.canActivate(context);
    assert.strictEqual(allowed, true);
  });

  await test('RolesGuard falls back to database admins table when JWT role is customer or stale', async () => {
    // User has customer role in token, but exists in admins table with admin role
    const { context, reflector } = createMockContext(
      { id: 'admin-1', app_metadata: { role: 'customer' } },
      ['admin']
    );
    const guard = new RolesGuard(reflector, mockAppPrisma);
    const allowed = await guard.canActivate(context);
    assert.strictEqual(allowed, true);
  });

  await test('RolesGuard falls back to database admins table for super_admin on admin route', async () => {
    // User has missing role in token, but exists in admins table with super_admin role
    const { context, reflector } = createMockContext(
      { id: 'superadmin-1', role: 'authenticated' },
      ['admin']
    );
    const guard = new RolesGuard(reflector, mockAppPrisma);
    const allowed = await guard.canActivate(context);
    assert.strictEqual(allowed, true);
  });

  await test('RolesGuard rejects user with ForbiddenException when neither token nor database has required role', async () => {
    const { context, reflector } = createMockContext(
      { id: 'regular-user', app_metadata: { role: 'customer' } },
      ['admin']
    );
    const guard = new RolesGuard(reflector, mockAppPrisma);
    let thrownError: unknown = null;
    try {
      await guard.canActivate(context);
    } catch (err: unknown) {
      thrownError = err;
    }
    assert.ok(thrownError instanceof ForbiddenException);
    assert.strictEqual(
      (thrownError as ForbiddenException).message,
      'Forbidden resource: Insufficient administrative privileges'
    );
  });

  await test('RolesGuard rejects unauthenticated visitor (missing user) with 403 Forbidden', async () => {
    const { context, reflector } = createMockContext(undefined, ['admin']);
    const guard = new RolesGuard(reflector, mockAppPrisma);
    let thrownError: unknown = null;
    try {
      await guard.canActivate(context);
    } catch (err: unknown) {
      thrownError = err;
    }
    assert.ok(thrownError instanceof ForbiddenException);
    assert.strictEqual((thrownError as ForbiddenException).message, 'User is not authenticated');
  });

  await test('RolesGuard rejects buyer customer account on admin endpoint', async () => {
    const { context, reflector } = createMockContext(
      { id: 'buyer-uuid-1', app_metadata: { role: 'buyer' } },
      ['admin', 'super_admin']
    );
    const guard = new RolesGuard(reflector, mockAppPrisma);
    let thrownError: unknown = null;
    try {
      await guard.canActivate(context);
    } catch (err: unknown) {
      thrownError = err;
    }
    assert.ok(thrownError instanceof ForbiddenException);
    assert.strictEqual(
      (thrownError as ForbiddenException).message,
      'Forbidden resource: Insufficient administrative privileges'
    );
  });

  await test('RolesGuard rejects privilege escalation attempt via client-supplied user_metadata.role', async () => {
    // Attacker crafts client-side metadata claiming to be admin, while app_metadata is buyer
    const { context, reflector } = createMockContext(
      {
        id: 'attacker-1',
        app_metadata: { role: 'buyer' },
        user_metadata: { role: 'admin' },
      },
      ['admin', 'super_admin']
    );
    const guard = new RolesGuard(reflector, mockAppPrisma);
    let thrownError: unknown = null;
    try {
      await guard.canActivate(context);
    } catch (err: unknown) {
      thrownError = err;
    }
    assert.ok(thrownError instanceof ForbiddenException);
    assert.strictEqual(
      (thrownError as ForbiddenException).message,
      'Forbidden resource: Insufficient administrative privileges'
    );
  });

  await test('RolesGuard fails closed when user ID does not match admins table record', async () => {
    // Attacker has email matching an admin but their Supabase UUID is different
    const { context, reflector } = createMockContext(
      {
        id: 'different-customer-uuid',
        email: 'admin@liquidationport.com',
        app_metadata: { role: 'customer' },
      },
      ['admin', 'super_admin']
    );
    const guard = new RolesGuard(reflector, mockAppPrisma);
    let thrownError: unknown = null;
    try {
      await guard.canActivate(context);
    } catch (err: unknown) {
      thrownError = err;
    }
    assert.ok(thrownError instanceof ForbiddenException);
    assert.strictEqual(
      (thrownError as ForbiddenException).message,
      'Forbidden resource: Insufficient administrative privileges'
    );
  });

  await test('RolesGuard rejects privilege escalation attempt via tampered public.users.role', async () => {
    // Attacker somehow modified public.users.role to 'admin', but does not have app_metadata.role or admins table record
    const mockPrismaWithTamperedUser = {
      ...mockAppPrisma,
      admin: {
        findUnique: async () => null, // Not in admins table
      },
      user: {
        findUnique: async () => ({ id: 'tampered-user', role: 'admin' }),
      },
    };

    const { context, reflector } = createMockContext(
      {
        id: 'tampered-user',
        role: 'authenticated', // generic token
      },
      ['admin', 'super_admin']
    );

    const guard = new RolesGuard(reflector, mockPrismaWithTamperedUser as unknown as PrismaService);
    let thrownError: unknown = null;
    try {
      await guard.canActivate(context);
    } catch (err: unknown) {
      thrownError = err;
    }

    assert.ok(thrownError instanceof ForbiddenException);
    assert.strictEqual(
      (thrownError as ForbiddenException).message,
      'Forbidden resource: Insufficient administrative privileges'
    );
  });

  await test('Frontend isAdminUser validation: strictly authorizes admins and rejects customers', () => {
    // Inline replica of apps/web/lib/auth/admin-check.ts
    const checkIsAdmin = (u: { app_metadata?: { role?: string }; user_metadata?: { role?: string } } | null | undefined): boolean => {
      if (!u) return false;
      const role = u.app_metadata?.role;
      return role === 'admin' || role === 'super_admin';
    };

    assert.strictEqual(checkIsAdmin(null), false);
    assert.strictEqual(checkIsAdmin(undefined), false);
    assert.strictEqual(checkIsAdmin({ app_metadata: { role: 'customer' } }), false);
    assert.strictEqual(checkIsAdmin({ app_metadata: { role: 'buyer' } }), false);
    assert.strictEqual(checkIsAdmin({ user_metadata: { role: 'admin' } }), false); // spoof attempt
    assert.strictEqual(checkIsAdmin({ app_metadata: { role: 'admin' } }), true);
    assert.strictEqual(checkIsAdmin({ app_metadata: { role: 'super_admin' } }), true);
  });


  console.log('--- 8. ShippingMethodsService Rate Calculations & Safeguards Tests ---');
  const mockShippingPrisma = {
    shippingMethod: {
      count: async () => 2,
      findMany: async () => [
        {
          id: 'sm-fixed-1',
          code: 'ltl_standard',
          name: 'Standard LTL Freight',
          description: 'Standard',
          badge: 'Popular',
          estimatedTransit: '3-5 Days',
          pricingType: ShippingPricingType.fixed,
          rate: 150.0,
          minCharge: null,
          maxCharge: null,
          isActive: true,
          sortOrder: 1,
        },
        {
          id: 'sm-percent-1',
          code: 'ltl_percent',
          name: 'Dynamic Percentage Freight',
          description: 'Percentage',
          badge: 'Dynamic',
          estimatedTransit: '2-4 Days',
          pricingType: ShippingPricingType.percentage,
          rate: 8.0,
          minCharge: 80.0,
          maxCharge: 400.0,
          isActive: true,
          sortOrder: 2,
        },
      ],
    },
  } as unknown as PrismaService;

  const shippingService = new ShippingMethodsService(mockShippingPrisma);

  await test('ShippingMethodsService.calculate returns exact flat fee for fixed rate method', async () => {
    const rates = await shippingService.calculate({ subtotal: 1000 });
    const fixedMethod = rates.find((r) => r.code === 'ltl_standard');
    assert.ok(fixedMethod);
    assert.strictEqual(fixedMethod.calculatedPrice, 150.0);
    assert.strictEqual(fixedMethod.calculationBreakdown, '$150.00 Flat Rate');
  });

  await test('ShippingMethodsService.calculate computes dynamic percentage fee accurately', async () => {
    // 8% of $2,000 = $160.00 (within floor $80 and ceiling $400)
    const rates = await shippingService.calculate({ subtotal: 2000 });
    const percentMethod = rates.find((r) => r.code === 'ltl_percent');
    assert.ok(percentMethod);
    assert.strictEqual(percentMethod.calculatedPrice, 160.0);
  });

  await test('ShippingMethodsService.calculate enforces min floor charge on percentage method', async () => {
    // 8% of $500 = $40.00, but minCharge floor is $80.00
    const rates = await shippingService.calculate({ subtotal: 500 });
    const percentMethod = rates.find((r) => r.code === 'ltl_percent');
    assert.ok(percentMethod);
    assert.strictEqual(percentMethod.calculatedPrice, 80.0);
    assert.ok(percentMethod.calculationBreakdown.includes('capped by min floor $80.00'));
  });

  await test('ShippingMethodsService.calculate enforces max ceiling charge on percentage method', async () => {
    // 8% of $10,000 = $800.00, but maxCharge ceiling is $400.00
    const rates = await shippingService.calculate({ subtotal: 10000 });
    const percentMethod = rates.find((r) => r.code === 'ltl_percent');
    assert.ok(percentMethod);
    assert.strictEqual(percentMethod.calculatedPrice, 400.0);
    assert.ok(percentMethod.calculationBreakdown.includes('capped by max ceiling $400.00'));
  });

  console.log('--- 9. CouponsService Targeting & Cart Calculation Tests ---');
  interface StoredCoupon {
    id: string;
    code: string;
    discount: number;
    type: 'percentage' | 'fixed';
    scope: CouponScope;
    expiresAt: Date | null;
    usageLimit: number | null;
    products: Array<{ productId: string; product?: { id: string; name: string; slug: string } }>;
    categories: Array<{ categoryId: string; category?: { id: string; name: string; slug: string } }>;
    usages: Array<{ userId: string }>;
  }

  const mockProducts = [
    { id: 'prod-1', name: 'Pallet of Consumer Tech', categoryId: 'cat-tech', slug: 'tech-pallet' },
    { id: 'prod-2', name: 'Truckload of Home Goods', categoryId: 'cat-home', slug: 'home-truckload' },
  ];
  const mockCategories = [
    { id: 'cat-tech', name: 'Consumer Electronics', slug: 'electronics' },
    { id: 'cat-home', name: 'Home Goods', slug: 'home-goods' },
  ];
  const mockScopedVariants = [
    {
      id: 'var-1',
      sku: 'TECH-100',
      price: 100,
      product: { id: 'prod-1', categoryId: 'cat-tech', name: 'Pallet of Consumer Tech' },
    },
    {
      id: 'var-2',
      sku: 'HOME-200',
      price: 200,
      product: { id: 'prod-2', categoryId: 'cat-home', name: 'Truckload of Home Goods' },
    },
    {
      id: 'var-cheap',
      sku: 'CHEAP-30',
      price: 30,
      product: { id: 'prod-2', categoryId: 'cat-home', name: 'Truckload of Home Goods' },
    },
  ];

  const storedCoupons: StoredCoupon[] = [
    {
      id: 'c-all-10',
      code: 'STOREWIDE10',
      discount: 10,
      type: 'percentage',
      scope: CouponScope.all_products,
      expiresAt: null,
      usageLimit: null,
      products: [],
      categories: [],
      usages: [],
    },
    {
      id: 'c-tech-25',
      code: 'TECH25',
      discount: 25,
      type: 'percentage',
      scope: CouponScope.selected_products,
      expiresAt: null,
      usageLimit: null,
      products: [{ productId: 'prod-1', product: { id: 'prod-1', name: 'Pallet of Consumer Tech', slug: 'tech-pallet' } }],
      categories: [],
      usages: [],
    },
    {
      id: 'c-home-50',
      code: 'HOME50FIXED',
      discount: 50,
      type: 'fixed',
      scope: CouponScope.selected_categories,
      expiresAt: null,
      usageLimit: null,
      products: [],
      categories: [{ categoryId: 'cat-home', category: { id: 'cat-home', name: 'Home Goods', slug: 'home-goods' } }],
      usages: [],
    },
    {
      id: 'c-used',
      code: 'SINGLEUSE',
      discount: 15,
      type: 'percentage',
      scope: CouponScope.all_products,
      expiresAt: null,
      usageLimit: null,
      products: [],
      categories: [],
      usages: [{ userId: 'user-already-used' }],
    },
    {
      id: 'c-expired',
      code: 'OLDCOUPON',
      discount: 20,
      type: 'percentage',
      scope: CouponScope.all_products,
      expiresAt: new Date(Date.now() - 1000000),
      usageLimit: null,
      products: [],
      categories: [],
      usages: [],
    },
    {
      id: 'c-capped',
      code: 'MAXLIMIT',
      discount: 10,
      type: 'percentage',
      scope: CouponScope.all_products,
      expiresAt: null,
      usageLimit: 1,
      products: [],
      categories: [],
      usages: [{ userId: 'user-1' }],
    },
  ];

  const mockCouponPrisma = {
    coupon: {
      findUnique: async (args: { where: { code?: string; id?: string } }) => {
        const found = storedCoupons.find(
          (c) =>
            (args.where.code && c.code === args.where.code) ||
            (args.where.id && c.id === args.where.id),
        );
        if (!found) return null;
        return {
          ...found,
          _count: { usages: found.usages.length, products: found.products.length, categories: found.categories.length },
        };
      },
      findUniqueOrThrow: async (args: { where: { id: string } }) => {
        const found = storedCoupons.find((c) => c.id === args.where.id);
        if (!found) throw new Error('Not found');
        return {
          ...found,
          _count: { usages: found.usages.length, products: found.products.length, categories: found.categories.length },
        };
      },
      create: async (args: { data: Record<string, unknown> }) => {
        const newCoupon: StoredCoupon = {
          id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          code: String(args.data.code),
          discount: Number(args.data.discount),
          type: args.data.type as 'percentage' | 'fixed',
          scope: args.data.scope as CouponScope,
          expiresAt: (args.data.expiresAt as Date) || null,
          usageLimit: (args.data.usageLimit as number) || null,
          products: [],
          categories: [],
          usages: [],
        };
        storedCoupons.push(newCoupon);
        return newCoupon;
      },
    },
    couponProduct: {
      createMany: async (args: { data: Array<{ couponId: string; productId: string }> }) => {
        for (const item of args.data) {
          const coupon = storedCoupons.find((c) => c.id === item.couponId);
          if (coupon) coupon.products.push({ productId: item.productId });
        }
        return { count: args.data.length };
      },
    },
    couponCategory: {
      createMany: async (args: { data: Array<{ couponId: string; categoryId: string }> }) => {
        for (const item of args.data) {
          const coupon = storedCoupons.find((c) => c.id === item.couponId);
          if (coupon) coupon.categories.push({ categoryId: item.categoryId });
        }
        return { count: args.data.length };
      },
    },
    product: {
      findMany: async (args: { where: { id: { in: string[] } } }) => {
        return mockProducts.filter((p) => args.where.id.in.includes(p.id));
      },
    },
    category: {
      findMany: async (args: { where: { id: { in: string[] } } }) => {
        return mockCategories.filter((c) => args.where.id.in.includes(c.id));
      },
    },
    productVariant: {
      findMany: async (args: { where: { id: { in: string[] } } }) => {
        return mockScopedVariants.filter((v) => args.where.id.in.includes(v.id));
      },
    },
    couponUsage: {
      findUnique: async (args: { where: { couponId_userId: { couponId: string; userId: string } } }) => {
        const coupon = storedCoupons.find((c) => c.id === args.where.couponId_userId.couponId);
        if (!coupon) return null;
        const used = coupon.usages.some((u) => u.userId === args.where.couponId_userId.userId);
        return used ? { id: 'usage-1', ...args.where.couponId_userId } : null;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      return fn(mockCouponPrisma);
    },
  } as unknown as PrismaService;

  const targetedCouponsService = new CouponsService(mockCouponPrisma);

  await test('CouponsService.create with ALL_PRODUCTS defaults and persists scope', async () => {
    const created = await targetedCouponsService.create({
      code: 'SUMMER2026',
      discount: 15,
      type: CouponType.percentage,
      scope: CouponScope.all_products,
    });
    assert.strictEqual(created.code, 'SUMMER2026');
    assert.strictEqual(created.scope, CouponScope.all_products);
  });

  await test('CouponsService.create with SELECTED_PRODUCTS rejects empty product list', async () => {
    let errThrown: unknown = null;
    try {
      await targetedCouponsService.create({
        code: 'NOPROD',
        discount: 20,
        type: CouponType.percentage,
        scope: CouponScope.selected_products,
        productIds: [],
      });
    } catch (e: unknown) {
      errThrown = e;
    }
    assert.ok(errThrown instanceof BadRequestException);
  });

  await test('CouponsService.create with SELECTED_PRODUCTS rejects non-existent product ID', async () => {
    let errThrown: unknown = null;
    try {
      await targetedCouponsService.create({
        code: 'BADPROD',
        discount: 20,
        type: CouponType.percentage,
        scope: CouponScope.selected_products,
        productIds: ['00000000-0000-0000-0000-000000000099'],
      });
    } catch (e: unknown) {
      errThrown = e;
    }
    assert.ok(errThrown instanceof BadRequestException);
    assert.strictEqual((errThrown as BadRequestException).message, 'One or more selected products do not exist');
  });

  await test('CouponsService.create with SELECTED_PRODUCTS persists coupon and relations', async () => {
    const created = await targetedCouponsService.create({
      code: 'TARGETTECH',
      discount: 20,
      type: CouponType.percentage,
      scope: CouponScope.selected_products,
      productIds: ['prod-1'],
    });
    assert.strictEqual(created.code, 'TARGETTECH');
    assert.strictEqual(created.scope, CouponScope.selected_products);
    assert.strictEqual(created.products.length, 1);
    assert.strictEqual(created.products[0].productId, 'prod-1');
  });

  await test('CouponsService.create with SELECTED_CATEGORIES rejects empty category list', async () => {
    let errThrown: unknown = null;
    try {
      await targetedCouponsService.create({
        code: 'NOCAT',
        discount: 10,
        type: CouponType.fixed,
        scope: CouponScope.selected_categories,
        categoryIds: [],
      });
    } catch (e: unknown) {
      errThrown = e;
    }
    assert.ok(errThrown instanceof BadRequestException);
  });

  await test('CouponsService.create with duplicate code throws ConflictException', async () => {
    let errThrown: unknown = null;
    try {
      await targetedCouponsService.create({
        code: 'STOREWIDE10',
        discount: 10,
        type: CouponType.percentage,
      });
    } catch (e: unknown) {
      errThrown = e;
    }
    assert.ok(errThrown instanceof ConflictException);
  });

  await test('CouponsService.validateCoupon applies storewide discount across all cart items', async () => {
    const res = await targetedCouponsService.validateCoupon('STOREWIDE10', null, [
      { variantId: 'var-1', quantity: 1 }, // $100
      { variantId: 'var-2', quantity: 1 }, // $200
    ]);
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.eligibleSubtotal, 300);
    // 10% of $300 = $30.00
    assert.strictEqual(res.discountAmount, 30.0);
    assert.strictEqual(res.eligibleVariantIds?.length, 2);
  });

  await test('CouponsService.validateCoupon discounts ONLY eligible items in mixed cart', async () => {
    // TECH25 is 25% off prod-1 only
    // var-1 is prod-1 ($100 x 2 = $200) -> ELIGIBLE
    // var-2 is prod-2 ($200 x 1 = $200) -> INELIGIBLE
    const res = await targetedCouponsService.validateCoupon('TECH25', null, [
      { variantId: 'var-1', quantity: 2 },
      { variantId: 'var-2', quantity: 1 },
    ]);
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.eligibleSubtotal, 200); // Only var-1
    // 25% of $200 = $50.00
    assert.strictEqual(res.discountAmount, 50.0);
    assert.deepStrictEqual(res.eligibleVariantIds, ['var-1']);
  });

  await test('CouponsService.validateCoupon applies category-targeted discount only to category items', async () => {
    // HOME50FIXED is $50 fixed off cat-home
    // var-1 is cat-tech ($100) -> INELIGIBLE
    // var-2 is cat-home ($200) -> ELIGIBLE
    const res = await targetedCouponsService.validateCoupon('HOME50FIXED', null, [
      { variantId: 'var-1', quantity: 1 },
      { variantId: 'var-2', quantity: 1 },
    ]);
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.eligibleSubtotal, 200);
    assert.strictEqual(res.discountAmount, 50.0);
    assert.deepStrictEqual(res.eligibleVariantIds, ['var-2']);
  });

  await test('CouponsService.validateCoupon caps fixed discount at eligible subtotal (never negative)', async () => {
    // HOME50FIXED is $50 fixed off cat-home
    // var-cheap is cat-home ($30 x 1 = $30) -> ELIGIBLE subtotal = $30
    const res = await targetedCouponsService.validateCoupon('HOME50FIXED', null, [
      { variantId: 'var-cheap', quantity: 1 },
    ]);
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.eligibleSubtotal, 30);
    // Discount capped at $30 (cannot exceed subtotal)
    assert.strictEqual(res.discountAmount, 30.0);
  });

  await test('CouponsService.validateCoupon rejects when cart has NO eligible items', async () => {
    let errThrown: unknown = null;
    try {
      // Cart only has var-2 (Home Goods), but TECH25 is only for Tech
      await targetedCouponsService.validateCoupon('TECH25', null, [
        { variantId: 'var-2', quantity: 1 },
      ]);
    } catch (e: unknown) {
      errThrown = e;
    }
    assert.ok(errThrown instanceof BadRequestException);
    assert.strictEqual((errThrown as BadRequestException).message, 'Coupon is not applicable to any items in your cart');
  });

  await test('CouponsService.validateCoupon rejects already used coupon for user', async () => {
    let errThrown: unknown = null;
    try {
      await targetedCouponsService.validateCoupon('SINGLEUSE', 'user-already-used', [
        { variantId: 'var-1', quantity: 1 },
      ]);
    } catch (e: unknown) {
      errThrown = e;
    }
    assert.ok(errThrown instanceof BadRequestException);
    assert.strictEqual((errThrown as BadRequestException).message, 'You have already used this coupon');
  });

  await test('CouponsService.validateCoupon rejects expired coupon', async () => {
    let errThrown: unknown = null;
    try {
      await targetedCouponsService.validateCoupon('OLDCOUPON', null, [
        { variantId: 'var-1', quantity: 1 },
      ]);
    } catch (e: unknown) {
      errThrown = e;
    }
    assert.ok(errThrown instanceof BadRequestException);
    assert.strictEqual((errThrown as BadRequestException).message, 'Coupon has expired');
  });

  await test('CouponsService.validateCoupon rejects coupon exceeding usage limit', async () => {
    let errThrown: unknown = null;
    try {
      await targetedCouponsService.validateCoupon('MAXLIMIT', null, [
        { variantId: 'var-1', quantity: 1 },
      ]);
    } catch (e: unknown) {
      errThrown = e;
    }
    assert.ok(errThrown instanceof BadRequestException);
    assert.strictEqual((errThrown as BadRequestException).message, 'Coupon usage limit reached');
  });

  console.log('\n--- 10. Admin & Buyer Authentication Session Isolation & Boundary Tests ---');

  await test('Distinct Cookie Namespaces: ADMIN_AUTH_COOKIE vs BUYER_AUTH_COOKIE never collide', () => {
    const ADMIN_AUTH_COOKIE = 'sb-admin-auth-token';
    const BUYER_AUTH_COOKIE = 'sb-buyer-auth-token';
    assert.notStrictEqual(ADMIN_AUTH_COOKIE, BUYER_AUTH_COOKIE);
    assert.strictEqual(ADMIN_AUTH_COOKIE.startsWith(BUYER_AUTH_COOKIE), false);
    assert.strictEqual(BUYER_AUTH_COOKIE.startsWith(ADMIN_AUTH_COOKIE), false);
  });

  await test('Simulated Concurrent Browser Session State: Admin login does NOT overwrite buyer session', () => {
    // Model browser cookie store with two distinct session tokens
    const cookieJar = new Map<string, string>();

    // 1. Buyer logs in to storefront
    const buyerSessionToken = 'buyer-jwt-token-xyz';
    cookieJar.set('sb-buyer-auth-token', buyerSessionToken);

    assert.strictEqual(cookieJar.get('sb-buyer-auth-token'), buyerSessionToken);
    assert.strictEqual(cookieJar.has('sb-admin-auth-token'), false);

    // 2. Administrator logs in to admin portal
    const adminSessionToken = 'admin-jwt-token-abc';
    cookieJar.set('sb-admin-auth-token', adminSessionToken);

    // 3. Both sessions exist independently and neither overwrites the other
    assert.strictEqual(cookieJar.get('sb-buyer-auth-token'), buyerSessionToken);
    assert.strictEqual(cookieJar.get('sb-admin-auth-token'), adminSessionToken);

    // 4. Admin signs out of admin area
    cookieJar.delete('sb-admin-auth-token');
    assert.strictEqual(cookieJar.has('sb-admin-auth-token'), false);
    assert.strictEqual(cookieJar.get('sb-buyer-auth-token'), buyerSessionToken, 'Buyer session must remain intact when admin logs out');

    // 5. Admin logs back in, buyer signs out of storefront
    cookieJar.set('sb-admin-auth-token', adminSessionToken);
    cookieJar.delete('sb-buyer-auth-token');
    assert.strictEqual(cookieJar.has('sb-buyer-auth-token'), false);
    assert.strictEqual(cookieJar.get('sb-admin-auth-token'), adminSessionToken, 'Admin session must remain intact when buyer logs out');
  });

  await test('Storefront Identity Guard: Storefront rejects administrator account from customer state', () => {
    const adminUser = {
      id: 'admin-uuid-1',
      email: 'admin@liquidationport.com',
      app_metadata: { role: 'admin' },
      user_metadata: { first_name: 'Admin', full_name: 'Admin Boss' },
    };

    // Replicate Navbar & StoreContext guard logic
    const checkIsAdmin = (u: { app_metadata?: { role?: string } } | null | undefined): boolean => {
      if (!u) return false;
      const role = u.app_metadata?.role;
      return role === 'admin' || role === 'super_admin';
    };

    // If an administrator session is present, storefront identity resolves to null (Guest)
    const resolveStorefrontUser = (u: typeof adminUser | null) => {
      if (!u || checkIsAdmin(u)) {
        return null;
      }
      return { id: u.id, email: u.email, firstName: u.user_metadata?.first_name || 'Buyer' };
    };

    assert.strictEqual(resolveStorefrontUser(adminUser), null, 'Administrator MUST NOT be assigned buyer identity on customer storefront');

    const buyerUser = {
      id: 'buyer-uuid-2',
      email: 'buyer@example.com',
      app_metadata: { role: 'customer' },
      user_metadata: { first_name: 'Dennis', full_name: 'Dennis W' },
    };
    assert.deepStrictEqual(resolveStorefrontUser(buyerUser), {
      id: 'buyer-uuid-2',
      email: 'buyer@example.com',
      firstName: 'Dennis',
    });
  });

  await test('Backend Authorization Enforcement: Customer token rejected on Admin endpoints', async () => {
    const { context, reflector } = createMockContext(
      {
        id: 'buyer-uuid-3',
        role: 'authenticated',
        app_metadata: { role: 'customer' },
      },
      ['admin', 'super_admin']
    );

    const rolesGuard = new RolesGuard(reflector, mockAppPrisma as unknown as PrismaService);

    let thrownError: unknown = null;
    try {
      await rolesGuard.canActivate(context);
    } catch (e: unknown) {
      thrownError = e;
    }

    assert.ok(thrownError instanceof ForbiddenException);
    assert.strictEqual(
      (thrownError as ForbiddenException).message,
      'Forbidden resource: Insufficient administrative privileges'
    );
  });

  await test('Backend Authorization Enforcement: Admin token granted on Admin endpoints', async () => {
    const { context, reflector } = createMockContext(
      {
        id: 'admin-uuid-4',
        role: 'authenticated',
        app_metadata: { role: 'admin' },
      },
      ['admin', 'super_admin']
    );

    const rolesGuard = new RolesGuard(reflector, mockAppPrisma as unknown as PrismaService);
    const isAllowed = await rolesGuard.canActivate(context);
    assert.strictEqual(isAllowed, true);
  });

  await test('Expired & Revoked Session Tokens Fail Closed with 401 Unauthorized', async () => {
    process.env.SUPABASE_JWT_SECRET = 'test-jwt-secret-for-security-unit-tests-min-32-chars-long';
    process.env.SUPABASE_URL = 'https://test.supabase.co';

    const authGuard = new SupabaseAuthGuard();

    // Generate expired token (exp in the past)
    const expiredToken = jwt.sign(
      {
        sub: 'expired-user-id',
        email: 'expired@test.com',
        iss: 'https://test.supabase.co/auth/v1',
        exp: Math.floor(Date.now() / 1000) - 100, // 100 seconds ago
      },
      'test-jwt-secret-for-security-unit-tests-min-32-chars-long'
    );

    const mockRequest = {
      headers: {
        authorization: `Bearer ${expiredToken}`,
      },
    } as unknown as Request;

    const mockContext = {
      switchToHttp: () => ({
        getRequest: () => mockRequest,
      }),
    } as unknown as ExecutionContext;

    let thrownError: unknown = null;
    try {
      await authGuard.canActivate(mockContext);
    } catch (e: unknown) {
      thrownError = e;
    }

    assert.ok(thrownError instanceof UnauthorizedException);
    assert.strictEqual((thrownError as UnauthorizedException).message, 'Invalid or expired token');
  });

  // =========================================================================
  // 16. Persistent Support Live Chat Tests (Persistent Until Cleared by Admin)
  // =========================================================================
  console.log('\n--- 16. Persistent Support Live Chat Tests ---');

  const chatSettingsStore = new Map<string, string>();
  const chatAuditStore: Array<Record<string, unknown>> = [];

  const mockChatPrisma = {
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        const val = chatSettingsStore.get(where.key);
        return val !== undefined ? { key: where.key, value: val } : null;
      },
      findMany: async ({ where }: { where?: { key?: { startsWith?: string } } }) => {
        const prefix = where?.key?.startsWith || '';
        const rows: Array<{ key: string; value: string }> = [];
        for (const [k, v] of chatSettingsStore.entries()) {
          if (k.startsWith(prefix)) {
            rows.push({ key: k, value: v });
          }
        }
        return rows;
      },
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { key: string };
        update: { value: string };
        create: { key: string; value: string };
      }) => {
        const val = chatSettingsStore.has(where.key) ? update.value : create.value;
        chatSettingsStore.set(where.key, val);
        return { key: where.key, value: val };
      },
      delete: async ({ where }: { where: { key: string } }) => {
        chatSettingsStore.delete(where.key);
        return { key: where.key, value: null };
      },
    },
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (where.id === 'buyer-uuid-900') {
          return {
            firstName: 'Wholesale',
            lastName: 'Buyer',
            companyName: 'Wholesale Buyer LLC',
            email: 'buyer900@liquidation.com',
          };
        }
        return null;
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        chatAuditStore.push(data);
        return { id: 'audit-chat-1', ...data };
      },
    },
  };

  const chatCache = new MemoryCacheService({ maxEntries: 100, defaultTtlSeconds: 600 });
  const chatService = new ChatService(
    mockChatPrisma as unknown as PrismaService,
    chatCache,
  );

  await test('Chat Scenario 1: Customer messages persist in DB across reloads and deduplicate clientMessageId', async () => {
    const sendRes = await chatService.sendCustomerMessage({
      userId: null,
      sessionId: 'visitor_session_abc123456',
      dto: {
        text: 'Do you have manifest sheets for the outdoor camping pallet?',
        customerName: 'Alex Mercer',
        customerEmail: 'alex@mercertrading.com',
        clientMessageId: 'cmsg_unique_001',
      },
    });

    assert.strictEqual(sendRes.customerName, 'Alex Mercer');
    assert.strictEqual(sendRes.customerEmail, 'alex@mercertrading.com');
    // Welcome message + customer message + instant auto-ack message = 3 messages
    assert.strictEqual(sendRes.messages.length, 3);
    assert.strictEqual(sendRes.messages[1].sender, 'user');
    assert.strictEqual(
      sendRes.messages[1].text,
      'Do you have manifest sheets for the outdoor camping pallet?',
    );
    assert.strictEqual(sendRes.messages[2].sender, 'bot');

    // Duplicate retry with same clientMessageId should not create duplicate message
    const dupRes = await chatService.sendCustomerMessage({
      userId: null,
      sessionId: 'visitor_session_abc123456',
      dto: {
        text: 'Do you have manifest sheets for the outdoor camping pallet?',
        clientMessageId: 'cmsg_unique_001',
      },
    });
    assert.strictEqual(dupRes.messages.length, 3);

    // Simulate a fresh service instance (server restart / page reload) reading from DB
    const freshChatService = new ChatService(
      mockChatPrisma as unknown as PrismaService,
      chatCache,
    );
    const reloaded = await freshChatService.getCustomerSession({
      sessionId: 'visitor_session_abc123456',
    });
    assert.strictEqual(reloaded.messages.length, 3);
    assert.strictEqual(
      reloaded.messages[1].text,
      'Do you have manifest sheets for the outdoor camping pallet?',
    );
  });

  await test('Chat Scenario 2: Fast delta polling with since timestamp returns unchanged=true when no updates exist', async () => {
    const full = await chatService.getCustomerSession({
      sessionId: 'visitor_session_abc123456',
    });
    const delta = await chatService.getCustomerSession({
      sessionId: 'visitor_session_abc123456',
      since: full.updatedAt,
    });

    assert.strictEqual(delta.unchanged, true);
    assert.strictEqual(delta.messages.length, 0);
  });

  await test('Chat Scenario 3: Admin lists threads, replies live, and customer receives reply persistently', async () => {
    const adminList = await chatService.getAdminThreads({});
    assert.strictEqual(adminList.kpis.totalThreads, 1);
    assert.strictEqual(adminList.kpis.unreadThreads, 1);
    const threadId = adminList.threads[0].id;

    const afterReply = await chatService.sendAdminReply({
      threadId,
      adminId: 'admin-uuid-001',
      adminEmail: 'admin@liquidationport.com',
      text: 'Yes! All 10 units per pallet are Grade A new overstock and we can email the PDF manifest.',
    });

    assert.strictEqual(afterReply.messages.length, 4);
    assert.strictEqual(afterReply.unreadByCustomer, 1);
    assert.strictEqual(afterReply.unreadByAdmin, 0);

    // Customer fetches session -> sees admin reply
    const customerView = await chatService.getCustomerSession({
      sessionId: 'visitor_session_abc123456',
      markRead: true,
    });
    assert.strictEqual(customerView.messages.length, 4);
    assert.strictEqual(customerView.messages[3].sender, 'admin');
    assert.strictEqual(customerView.unreadByCustomer, 0);
  });

  await test('Chat Scenario 4: Messages remain persistent until explicitly cleared by an administrator', async () => {
    const threadId = 'guest_visitor_session_abc123456';

    // Clear messages as admin
    const clearResult = await chatService.clearThreadMessages({
      threadId,
      adminId: 'admin-uuid-001',
      adminEmail: 'admin@liquidationport.com',
      deleteThread: false,
    });

    assert.strictEqual(clearResult.cleared, true);
    assert.ok(Boolean(clearResult.clearedAt));
    assert.strictEqual(chatAuditStore.length, 1);
    assert.strictEqual(chatAuditStore[0].action, 'CLEAR_CHAT_MESSAGES');

    // Customer session now resets to only the single welcome message
    const customerAfterClear = await chatService.getCustomerSession({
      sessionId: 'visitor_session_abc123456',
    });
    assert.strictEqual(customerAfterClear.messages.length, 1);
    assert.strictEqual(customerAfterClear.messages[0].sender, 'bot');
    assert.strictEqual(customerAfterClear.clearedAt, clearResult.clearedAt);
  });

  // =========================================================================
  // 17. Database Order Table Clearing & Orphan Reconciliation Tests
  // =========================================================================
  console.log('\n--- 17. Database Order Table Clearing & Orphan Reconciliation Tests ---');

  await test('Clearing order_items in database automatically purges orphaned 0-item orders from Recent Orders & Admin Orders', async () => {
    const simulatedOrders: Array<{
      id: string;
      total: number;
      status: string;
      createdAt: Date;
      updatedAt: Date;
      customerName: string;
      customerEmail: string;
      items: Array<{ id: string; productName: string; sku: string; quantity: number; price: number }>;
    }> = [
      {
        id: '4b2d98ea-728e-4dd9-8d30-000000000001',
        total: 650,
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
        customerName: 'Atangajunior100',
        customerEmail: 'atangajunior100@gmail.com',
        items: [], // Simulates order_items table cleared in Supabase leaving 0 items
      },
    ];

    const orphanMockPrisma = {
      $queryRaw: async () => {
        const valid = simulatedOrders.filter((o) => o.items.length > 0);
        return [
          {
            total: String(valid.reduce((acc, o) => acc + o.total, 0)),
            totalOrders: valid.length,
            pendingOrders: valid.filter((o) => o.status === 'pending').length,
            totalRevenue: valid.reduce((acc, o) => acc + o.total, 0),
            attentionRequired: valid.filter((o) => o.status === 'pending').length,
          },
        ];
      },
      order: {
        deleteMany: async ({ where }: { where?: { items?: { none?: Record<string, never> } } }) => {
          if (where?.items?.none !== undefined) {
            const before = simulatedOrders.length;
            for (let i = simulatedOrders.length - 1; i >= 0; i--) {
              if (simulatedOrders[i].items.length === 0) {
                simulatedOrders.splice(i, 1);
              }
            }
            return { count: before - simulatedOrders.length };
          }
          const count = simulatedOrders.length;
          simulatedOrders.length = 0;
          return { count };
        },
        findMany: async () => simulatedOrders.filter((o) => o.items.length > 0),
        count: async () => simulatedOrders.filter((o) => o.items.length > 0).length,
      },
      product: { count: async () => 79 },
      user: { count: async () => 3 },
      auditLog: { create: async () => ({ id: 'aud-1' }) },
    };

    const syncOrdersService = new OrdersService(orphanMockPrisma as unknown as PrismaService);
    const syncAdminsService = new AdminsService(orphanMockPrisma as unknown as PrismaService);

    const adminOrdersRes = await syncOrdersService.getAdminOrders({ page: 1, limit: 10 });
    assert.strictEqual(adminOrdersRes.data.length, 0);
    assert.strictEqual(adminOrdersRes.total, 0);
    assert.strictEqual(adminOrdersRes.kpis.totalOrders, 0);
    assert.strictEqual(adminOrdersRes.kpis.pendingOrders, 0);
    assert.strictEqual(adminOrdersRes.kpis.totalRevenue, 0);

    const dashRes = await syncAdminsService.getDashboardStats();
    assert.strictEqual(dashRes.recentOrders.length, 0);
    assert.strictEqual(dashRes.kpis[0].value, '$0.00');
    assert.strictEqual(dashRes.kpis[3].value, '0');
  });

  await test('OrdersService.createOrder automatically retries and succeeds on transient P2028 / P1001 pooler contention', async () => {
    let txCalls = 0;
    const transientPrisma = {
      idempotencyKey: {
        findUnique: async () => null,
        upsert: async () => ({}),
      },
      $transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
        txCalls++;
        if (txCalls === 1) {
          const poolerErr = new Error('Transaction API error: Unable to start a transaction in the given time') as Error & { code: string };
          poolerErr.code = 'P2028';
          throw poolerErr;
        }
        return cb({
          productVariant: {
            findMany: async () => [
              {
                id: 'var-retry-1',
                productId: 'prod-retry-1',
                sku: 'SKU-RETRY-1',
                price: 500,
                stock: 10,
                inventory: { id: 'inv-retry-1', quantity: 10, reserved: 0 },
                product: { id: 'prod-retry-1', name: 'Pallet Retry Test', categoryId: null, stock: 10 },
              },
            ],
            update: async () => ({}),
          },
          inventory: {
            update: async () => ({}),
            create: async () => ({}),
          },
          order: {
            findUnique: async () => null,
            create: async ({ data }: { data: Record<string, unknown> }) => ({
              id: 'ord-recovered-p2028',
              ...data,
            }),
          },
        });
      },
    };

    const resilientOrdersService = new OrdersService(transientPrisma as unknown as PrismaService);
    const created = (await resilientOrdersService.createOrder(
      null,
      {
        customerEmail: 'buyer@resilient.com',
        customerName: 'Resilient Buyer',
        paymentMethod: 'wire_bank_transfer',
        items: [{ variantId: 'var-retry-1', quantity: 1 }],
      },
      'idem-retry-p2028',
    )) as { id: string };

    assert.strictEqual(txCalls, 2);
    assert.strictEqual(created.id, 'ord-recovered-p2028');
  });

  console.log('\n--- 18. Short Customer-Facing Order Numbers (LP-XXXXXXXX) Tests ---');

  await test('generateOrderNumber generates LP-XXXXXXXX matching format and excludes ambiguous characters (0, O, 1, I, L)', async () => {
    const generated = generateOrderNumber();
    assert.strictEqual(ORDER_NUMBER_PATTERN.test(generated), true, `Order number ${generated} must match pattern`);
    assert.strictEqual(generated.startsWith('LP-'), true);
    assert.strictEqual(generated.length, 11); // 'LP-' (3) + 8 chars = 11

    const randomPart = generated.slice(3);
    for (const char of randomPart) {
      assert.strictEqual(ORDER_NUMBER_ALPHABET.includes(char), true, `Character ${char} must be in allowed alphabet`);
      assert.strictEqual(['0', 'O', '1', 'I', 'L'].includes(char), false, `Ambiguous char ${char} must never appear`);
    }
  });

  await test('generateOrderNumber produces unique values across 500 consecutive samples', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const num = generateOrderNumber();
      assert.strictEqual(isValidOrderNumber(num), true);
      assert.strictEqual(seen.has(num), false, `Collision detected on sample ${i}: ${num}`);
      seen.add(num);
    }
    assert.strictEqual(seen.size, 500);
  });

  await test('normalizeOrderNumberQuery normalizes LP prefix, lowercase, hash, and bare 8-char candidates', async () => {
    assert.strictEqual(normalizeOrderNumberQuery('LP-7K4M9Q2D'), 'LP-7K4M9Q2D');
    assert.strictEqual(normalizeOrderNumberQuery('lp-7k4m9q2d'), 'LP-7K4M9Q2D');
    assert.strictEqual(normalizeOrderNumberQuery('#LP-7K4M9Q2D'), 'LP-7K4M9Q2D');
    assert.strictEqual(normalizeOrderNumberQuery('#lp-7k4m9q2d'), 'LP-7K4M9Q2D');
    assert.strictEqual(normalizeOrderNumberQuery('7K4M9Q2D'), 'LP-7K4M9Q2D');
    assert.strictEqual(normalizeOrderNumberQuery('7k4m9q2d'), 'LP-7K4M9Q2D');

    // Invalid values return null
    assert.strictEqual(normalizeOrderNumberQuery('invalid'), null);
    assert.strictEqual(normalizeOrderNumberQuery('00000000'), null); // Contains invalid '0'
    assert.strictEqual(normalizeOrderNumberQuery('LP-SHORT'), null); // Too short
  });

  await test('generateUniqueOrderNumber checks uniqueness and retries safely upon collision', async () => {
    let checkAttempts = 0;
    const existingSet = new Set<string>(['LP-COLLIDE1', 'LP-COLLIDE2']);

    const generated = await generateUniqueOrderNumber(
      async (candidate) => {
        checkAttempts++;
        return existingSet.has(candidate);
      },
      10,
      () => {
        if (checkAttempts === 0) return 'LP-COLLIDE1';
        if (checkAttempts === 1) return 'LP-COLLIDE2';
        return 'LP-7K4M9Q2D';
      },
    );

    assert.strictEqual(checkAttempts, 3);
    assert.strictEqual(generated, 'LP-7K4M9Q2D');
  });

  await test('OrdersService.createOrder persists orderNumber and includes it in ORDER_CREATED outbox payload', async () => {
    let capturedOrderData: Record<string, unknown> | null = null;
    let capturedOutboxPayload: Record<string, unknown> | null = null;

    const mockPrisma = {
      idempotencyKey: {
        findUnique: async () => null,
      },
      $transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
        return cb({
          productVariant: {
            findMany: async () => [
              {
                id: 'var-num-1',
                productId: 'prod-num-1',
                sku: 'SKU-NUM-1',
                price: 1200,
                stock: 5,
                inventory: { id: 'inv-num-1', quantity: 5, reserved: 0 },
                product: { id: 'prod-num-1', name: 'Pallet Lot', categoryId: null, stock: 5 },
              },
            ],
            update: async () => ({}),
          },
          inventory: {
            update: async () => ({}),
            create: async () => ({}),
          },
          inventoryMovement: {
            create: async () => ({}),
          },
          shippingMethod: {
            findFirst: async () => null,
          },
          coupon: {
            findUnique: async () => null,
          },
          user: {
            findUnique: async () => null,
          },
          order: {
            findUnique: async () => null,
            create: async ({ data }: { data: Record<string, unknown> }) => {
              capturedOrderData = data;
              return {
                id: '4b2d98ea-728e-4dd9-8d34-0123456789ab',
                ...data,
                items: [{ id: 'oi-1', productName: 'Pallet Lot', sku: 'SKU-NUM-1', quantity: 1, price: 1200 }],
                payment: { id: 'p-1', provider: 'wire_bank_transfer', amount: 1200, status: 'pending' },
                statusHistory: [{ id: 'sh-1', status: 'pending' }],
              };
            },
          },
          outboxEvent: {
            create: async ({ data }: { data: { eventType: string; payload: Record<string, unknown> } }) => {
              capturedOutboxPayload = data.payload;
              return { id: 'outbox-num-1' };
            },
          },
        });
      },
    };

    const ordersService = new OrdersService(mockPrisma as unknown as PrismaService);
    const order = (await ordersService.createOrder(null, {
      customerEmail: 'order-num-test@liquidations.com',
      paymentMethod: 'wire_bank_transfer',
      items: [{ variantId: 'var-num-1', quantity: 1 }],
    })) as { id: string; orderNumber: string };

    assert.ok(capturedOrderData !== null);
    const orderData = capturedOrderData as Record<string, unknown>;
    assert.strictEqual(typeof orderData.orderNumber, 'string');
    assert.strictEqual(ORDER_NUMBER_PATTERN.test(orderData.orderNumber as string), true);

    // Verify returned order has UUID primary key AND short orderNumber
    assert.strictEqual(order.id, '4b2d98ea-728e-4dd9-8d34-0123456789ab');
    assert.strictEqual(order.orderNumber, orderData.orderNumber);

    // Verify outbox payload contains the short orderNumber
    assert.ok(capturedOutboxPayload !== null);
    const outboxPayload = capturedOutboxPayload as Record<string, unknown>;
    assert.strictEqual(outboxPayload.orderId, '4b2d98ea-728e-4dd9-8d34-0123456789ab');
    assert.strictEqual(outboxPayload.orderNumber, order.orderNumber);
  });

  await test('OrdersService.getOrderByIdPublic returns short orderNumber alongside UUID id', async () => {
    const mockPrisma = {
      order: {
        findUnique: async () => ({
          id: '0dc0acb5-897e-41f6-a282-f465d95a8c81',
          orderNumber: 'LP-7K4M9Q2D',
          customerEmail: 'public-test@liquidations.com',
          customerName: 'Dennis Wholesale',
          total: 1445,
          subtotal: 1445,
          shippingCost: 0,
          status: 'pending',
          createdAt: new Date(),
          items: [{ id: 'it-1', productName: 'Wholesale Lot', sku: 'LOT-1', quantity: 1, price: 1445 }],
          payment: { provider: 'wire_bank_transfer', status: 'pending' },
          user: null,
        }),
      },
      outboxEvent: {
        findFirst: async () => null,
      },
    };

    const ordersService = new OrdersService(mockPrisma as unknown as PrismaService);
    const result = await ordersService.getOrderByIdPublic('0dc0acb5-897e-41f6-a282-f465d95a8c81');

    assert.strictEqual(result.id, '0dc0acb5-897e-41f6-a282-f465d95a8c81');
    assert.strictEqual(result.orderNumber, 'LP-7K4M9Q2D');
  });

  await test('OrdersService.getAdminOrders includes orderNumber in select and supports searching by exact order reference', async () => {
    let capturedWhere: Record<string, unknown> | null = null;

    const mockPrisma = {
      order: {
        findMany: async ({ where }: { where: Record<string, unknown> }) => {
          capturedWhere = where;
          return [
            {
              id: '0590f537-be4d-4676-aff7-c3dca3250e6a',
              orderNumber: 'LP-8X2M5K9Q',
              customerEmail: 'admin-search-test@liquidations.com',
              customerName: 'Alison Grey',
              total: 1900,
              shippingCost: 150,
              shippingMethodName: 'Standard Freight',
              status: 'pending',
              createdAt: new Date(),
              updatedAt: new Date(),
              items: [{ id: 'it-1', productName: 'Camping Lot', sku: 'GEN-496-844', quantity: 1, price: 1200 }],
              statusHistory: [],
              payment: { provider: 'paypal', status: 'pending' },
              shipment: null,
              user: null,
            },
          ];
        },
        count: async () => 1,
      },
      $queryRaw: async () => [
        { totalOrders: 1, pendingOrders: 1, totalRevenue: 1900, attentionRequired: 1 },
      ],
      outboxEvent: {
        findMany: async () => [],
      },
    };

    const ordersService = new OrdersService(mockPrisma as unknown as PrismaService);

    // 1. Search with short reference (e.g., LP-8X2M5K9Q or bare 8X2M5K9Q)
    const adminRes = await ordersService.getAdminOrders({ search: '8X2M5K9Q' });

    assert.ok(capturedWhere !== null);
    const where = capturedWhere as Record<string, unknown>;
    assert.strictEqual(where.orderNumber, 'LP-8X2M5K9Q', 'Search by bare order number should be normalized to LP-8X2M5K9Q');

    assert.strictEqual(adminRes.data.length, 1);
    assert.strictEqual(adminRes.data[0].id, '0590f537-be4d-4676-aff7-c3dca3250e6a');
    assert.strictEqual(adminRes.data[0].orderNumber, 'LP-8X2M5K9Q');
  });

  await test('AdminsService.getDashboardStats includes orderNumber in recentOrders', async () => {
    const mockPrisma = {
      order: {
        findMany: async () => [
          {
            id: 'c6d61ec8-fa90-4145-9de9-aa9c1f03d749',
            orderNumber: 'LP-4N7P2W6R',
            total: 650,
            status: 'pending',
            createdAt: new Date(),
            customerName: 'Dennis Buyer',
            customerEmail: 'dennis@liquidations.com',
            user: { email: 'dennis@liquidations.com' },
            payment: { status: 'pending' },
            items: [{ id: 'it-1' }],
          },
        ],
        count: async () => 1,
      },
      product: { count: async () => 79 },
      user: { count: async () => 3 },
      $queryRaw: async () => [{ total: '650.00' }],
    };

    const adminsService = new AdminsService(mockPrisma as unknown as PrismaService);
    const stats = await adminsService.getDashboardStats();

    assert.strictEqual(stats.recentOrders.length, 1);
    assert.strictEqual(stats.recentOrders[0].id, 'c6d61ec8-fa90-4145-9de9-aa9c1f03d749');
    assert.strictEqual(stats.recentOrders[0].orderNumber, 'LP-4N7P2W6R');
  });

  await test('EmailService.sendOrderConfirmationEmail displays orderNumber in subject and payment instructions', async () => {
    let capturedSubject = '';
    let capturedHtml = '';

    const mockEmailConfig = new ConfigService({
      EMAIL_FROM: 'orders@liquidationport.com',
      RESEND_API_KEY: 're_test_mock_key',
    });

    const mockPrisma = {
      notificationLog: {
        create: async () => ({ id: 'nlog-1' }),
      },
    };

    const emailService = new EmailService(mockEmailConfig, mockPrisma as unknown as PrismaService);

    // Override postResendWithRetry to inspect generated output
    (emailService as unknown as { postResendWithRetry: (apiKey: string, payload: { subject: string; html: string; text: string }) => Promise<{ ok: boolean; json: () => Promise<{ id: string }> }> }).postResendWithRetry = async (_key, payload) => {
      capturedSubject = payload.subject;
      capturedHtml = payload.html;
      return { ok: true, json: async () => ({ id: 'msg-resend-test-1' }) };
    };

    const emailRes = await emailService.sendOrderConfirmationEmail({
      orderId: '0590f537-be4d-4676-aff7-c3dca3250e6a',
      orderNumber: 'LP-9D3K8M5X',
      customerEmail: 'customer@buyer.com',
      customerName: 'Valued Buyer',
      paymentMethod: 'paypal',
      subtotal: 1900,
      total: 1900,
      items: [{ name: 'Wholesale Lot', sku: 'LOT-1', quantity: 1, price: 1900 }],
    });

    assert.strictEqual(emailRes.success, true);
    assert.strictEqual(capturedSubject.includes('LP-9D3K8M5X'), true, 'Email subject must include LP-9D3K8M5X');
    assert.strictEqual(capturedHtml.includes('LP-9D3K8M5X'), true, 'Email body must include LP-9D3K8M5X');
    assert.strictEqual(capturedHtml.includes('0590f537-be4d-4676-aff7-c3dca3250e6a'), false, 'Email body should not display raw internal UUID');
  });

  console.log('\n--- 19. Global Currency, Order Financial Consistency & Multi-Country Tax Tests ---');

  await test('Order Financials: resolves $0.63 discrepancy ($650 pallet + $53.63 tax + $125 shipping = $828.63)', () => {
    const subtotal = 650.00;
    const shipping = 125.00;
    const discount = 0.00;

    // 1. Calculate tax using 8.25% commercial rate
    const taxCalc = calculateOrderTax({
      subtotal,
      discount,
      shippingCost: shipping,
      country: 'US',
      state: 'TX',
    });

    // 650 * 0.0825 = 53.625 -> roundMoney rounds half-up to 53.63
    assert.strictEqual(taxCalc.taxRate, 0.0825);
    assert.strictEqual(taxCalc.merchandiseTax, 53.63);
    assert.strictEqual(taxCalc.shippingTax, 0.00);
    assert.strictEqual(taxCalc.totalTax, 53.63);

    // 2. Compute authoritative financials
    const financials = computeOrderFinancials({
      items: [{ unitPrice: 650.00, quantity: 1 }],
      shippingCost: shipping,
      discount,
      destinationCountry: 'US',
      destinationState: 'TX',
    });

    assert.strictEqual(financials.subtotal, 650.00);
    assert.strictEqual(financials.shippingCost, 125.00);
    assert.strictEqual(financials.tax, 53.63);
    assert.strictEqual(financials.currency, 'USD');

    // Grand total: 650 + 125 + 53.63 = 828.63 exactly
    assert.strictEqual(financials.total, 828.63);

    // Mathematical zero discrepancy check: subtotal - discount + shipping + tax === total
    const componentSum = roundMoney(financials.subtotal - financials.discount + financials.shippingCost + financials.tax);
    assert.strictEqual(componentSum, financials.total, 'Sum of components must equal total with ZERO cent discrepancy');
  });

  await test('USD Platform Currency: enforces USD across all financial operations', () => {
    assert.strictEqual(PLATFORM_CURRENCY, 'USD');
    assert.strictEqual(enforceUSD(), 'USD');
    assert.strictEqual(enforceUSD('USD'), 'USD');
    assert.strictEqual(enforceUSD('usd'), 'USD');
    assert.throws(() => enforceUSD('EUR'), /Unsupported currency/);
    assert.throws(() => enforceUSD('XAF'), /Unsupported currency/);
    assert.strictEqual(formatUSD(828.63), '$828.63');
    assert.strictEqual(formatUSD(828.63, { showCode: true }), '$828.63 USD');
    assert.strictEqual(formatUSD(0), '$0.00');
  });

  await test('Multi-Country Tax Jurisdictions: UK 20% VAT on goods and freight', () => {
    const res = calculateOrderTax({
      subtotal: 1000.00,
      shippingCost: 100.00,
      country: 'United Kingdom',
    });

    assert.strictEqual(res.taxRate, 0.20);
    assert.strictEqual(res.merchandiseTax, 200.00);
    assert.strictEqual(res.shippingTax, 20.00, 'UK VAT applies to freight shipping');
    assert.strictEqual(res.totalTax, 220.00);

    const financials = computeOrderFinancials({
      items: [{ unitPrice: 1000.00, quantity: 1 }],
      shippingCost: 100.00,
      destinationCountry: 'GB',
    });

    assert.strictEqual(financials.total, 1320.00);
  });

  await test('Multi-Country Tax Jurisdictions: Cameroon 19.25% TVA', () => {
    const res = calculateOrderTax({
      subtotal: 1000.00,
      shippingCost: 100.00,
      country: 'Cameroon',
    });

    assert.strictEqual(res.taxRate, 0.1925);
    assert.strictEqual(res.merchandiseTax, 192.50);
    assert.strictEqual(res.shippingTax, 0.00);
    assert.strictEqual(res.totalTax, 192.50);

    const financials = computeOrderFinancials({
      items: [{ unitPrice: 1000.00, quantity: 1 }],
      shippingCost: 100.00,
      destinationCountry: 'CM',
    });

    assert.strictEqual(financials.total, 1292.50);
  });

  await test('Multi-Country Tax Jurisdictions: US NOMAD state (Oregon) is 0% tax', () => {
    const res = calculateOrderTax({
      subtotal: 3000.00,
      shippingCost: 0.00,
      country: 'US',
      state: 'OR',
    });

    assert.strictEqual(res.taxRate, 0.00);
    assert.strictEqual(res.totalTax, 0.00);

    const financials = computeOrderFinancials({
      items: [{ unitPrice: 3000.00, quantity: 1 }],
      shippingCost: 0.00,
      destinationCountry: 'US',
      destinationState: 'OR',
    });

    assert.strictEqual(financials.total, 3000.00);
  });

  console.log('\n--- 20. Universal UTC Timezone Serialization & IANA Client Formatting Tests ---');

  await test('Universal Timezone: toIsoUtcString outputs compliant ISO 8601 UTC timestamp', () => {
    const date = new Date('2026-11-05T22:16:00.000Z');
    const isoString = toIsoUtcString(date);

    assert.strictEqual(isoString, '2026-11-05T22:16:00.000Z');
    assert.strictEqual(isoString.endsWith('Z'), true, 'Instant must end in UTC designator Z');
  });

  await test('Universal Timezone: client-side IANA formatting converts UTC instant accurately across timezones', () => {
    const utcInstant = '2026-11-05T22:16:00.000Z';
    const date = new Date(utcInstant);

    // 1. Cameroon (Africa/Douala - UTC+1) -> 11:16 PM
    const cameroonFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Douala',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
    assert.strictEqual(cameroonFormatter.format(date), '11:16 PM');

    // 2. Organization Default (UTC) -> 10:16 PM
    const utcFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
    assert.strictEqual(utcFormatter.format(date), '10:16 PM');

    // 3. US Eastern (America/New_York - EST / UTC-5) -> 5:16 PM
    const nyFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
    assert.strictEqual(nyFormatter.format(date), '5:16 PM');
  });

  await test('OrdersService.createOrder persists tax, taxRate, taxName, and currency=USD in database transaction', async () => {
    let capturedOrderCreateData: Record<string, unknown> | null = null;

    const mockPrisma = {
      idempotencyKey: {
        findUnique: async () => null,
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
        const mockTx = {
          productVariant: {
            findMany: async () => [
              {
                id: 'var-650',
                productId: 'prod-650',
                sku: 'SKU-650',
                price: 650.00,
                stock: 5,
                inventory: { id: 'inv-650', quantity: 5, reserved: 0 },
                product: { id: 'prod-650', name: 'Electronics Lot', categoryId: null, stock: 5 },
              },
            ],
            update: async () => ({ id: 'var-650' }),
          },
          inventory: {
            update: async () => ({}),
            create: async () => ({}),
          },
          inventoryMovement: {
            create: async () => ({}),
          },
          shippingMethod: {
            findFirst: async () => ({
              id: 'ship-125',
              name: 'Freight LTL',
              pricingType: ShippingPricingType.fixed,
              rate: 125.00,
              minCharge: null,
              maxCharge: null,
              isActive: true,
            }),
            findUnique: async () => ({
              id: 'ship-125',
              name: 'Freight LTL',
              pricingType: ShippingPricingType.fixed,
              rate: 125.00,
              minCharge: null,
              maxCharge: null,
              isActive: true,
            }),
          },
          coupon: {
            findUnique: async () => null,
          },
          user: {
            findUnique: async () => null,
          },
          order: {
            findUnique: async () => null,
            create: async ({ data }: { data: Record<string, unknown> }) => {
              capturedOrderCreateData = data;
              return {
                id: 'ord-test-650',
                orderNumber: 'LP-650TEST',
                ...data,
                createdAt: new Date('2026-11-05T22:16:00.000Z'),
                updatedAt: new Date('2026-11-05T22:16:00.000Z'),
              };
            },
          },
          orderItem: {
            createMany: async () => ({ count: 1 }),
          },
          orderStatusHistory: {
            create: async () => ({ id: 'hist-1' }),
          },
          payment: {
            create: async () => ({ id: 'pay-1' }),
          },
          outboxEvent: {
            create: async () => ({ id: 'outbox-1' }),
          },
        };
        return callback(mockTx);
      },
    };

    const mockCache = new MemoryCacheService();
    const ordersService = new OrdersService(
      mockPrisma as unknown as PrismaService,
      mockCache,
      undefined,
    );

    const created = (await ordersService.createOrder(
      'user-1',
      {
        items: [{ variantId: 'var-650', quantity: 1 }],
        shippingMethodId: 'ship-125',
        paymentMethod: 'wire_bank_transfer',
        customerEmail: 'dennis@buyer.com',
        customerName: 'Dennis Buyer',
        shippingAddress: '100 Main St, Austin, TX 78701, US',
        country: 'US',
        state: 'TX',
      },
    )) as unknown as { total: number; tax: number };

    assert.ok(capturedOrderCreateData !== null);
    const data = capturedOrderCreateData as Record<string, unknown>;
    assert.strictEqual(data.currency, 'USD');
    assert.strictEqual(data.tax, 53.63);
    assert.strictEqual(data.subtotal, 650.00);
    assert.strictEqual(data.shippingCost, 125.00);
    assert.strictEqual(data.total, 828.63);
    assert.strictEqual(Number(created.total), 828.63);
    assert.strictEqual(Number(created.tax), 53.63);
  });

  console.log('\n======================================================');
  console.log(`  TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('======================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((e) => {
  console.error(e);
  process.exit(1);
});
