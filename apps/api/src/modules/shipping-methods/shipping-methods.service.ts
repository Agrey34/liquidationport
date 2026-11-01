import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
  Inject,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { CACHE_SERVICE, ICacheService } from '../../common/cache/cache.interface';
import {
  CreateShippingMethodDto,
  UpdateShippingMethodDto,
  CalculateShippingDto,
} from './dto/shipping-method.dto';
import { Prisma, ShippingPricingType } from '@prisma/client';
import { computeShippingCost, MAX_SHIPPING_PERCENTAGE } from './shipping-pricing.util';

export interface CalculatedShippingMethodResult {
  id: string;
  code: string;
  name: string;
  description: string | null;
  badge: string | null;
  estimatedTransit: string | null;
  pricingType: ShippingPricingType;
  rate: number;
  minCharge: number | null;
  maxCharge: number | null;
  isActive: boolean;
  sortOrder: number;
  calculatedPrice: number;
  calculationBreakdown: string;
}

const DEFAULT_METHODS = [
  {
    code: 'ltl_standard',
    name: 'Standard LTL Freight (Commercial Dock / Curbside)',
    badge: 'MOST POPULAR',
    description: '3–5 Business Days • Scheduled delivery appointment included',
    estimatedTransit: '3–5 Business Days',
    pricingType: ShippingPricingType.fixed,
    rate: 150.0,
    minCharge: null,
    maxCharge: null,
    isActive: true,
    sortOrder: 1,
  },
  {
    code: 'ltl_priority',
    name: 'Priority Guaranteed Freight (Dedicated Dispatch)',
    badge: 'EXPEDITED FREIGHT',
    description: '1–2 Business Days • Dedicated hot-shot driver & zero transfer hubs',
    estimatedTransit: '1–2 Business Days',
    pricingType: ShippingPricingType.fixed,
    rate: 295.0,
    minCharge: null,
    maxCharge: null,
    isActive: true,
    sortOrder: 2,
  },
  {
    code: 'local_pickup',
    name: 'Central Terminal Local Pickup (Will-Call Dock)',
    badge: 'FREE PICKUP',
    description: 'Ready in 24 Hours • Dallas Central Hub (Bay 4) • Bring Box Truck or Flatbed',
    estimatedTransit: 'Ready in 24 Hours',
    pricingType: ShippingPricingType.fixed,
    rate: 0.0,
    minCharge: null,
    maxCharge: null,
    isActive: true,
    sortOrder: 3,
  },
];

@Injectable()
export class ShippingMethodsService {
  private readonly logger = new Logger(ShippingMethodsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(CACHE_SERVICE) private readonly cacheService?: ICacheService,
  ) {}

  /**
   * Seeds default freight shipping options if the table is currently empty
   */
  async seedDefaultsIfEmpty(): Promise<void> {
    try {
      const count = await this.prisma.shippingMethod.count();
      if (count === 0) {
        this.logger.log('No shipping methods found. Seeding initial freight shipping methods...');
        for (const def of DEFAULT_METHODS) {
          await this.prisma.shippingMethod.upsert({
            where: { code: def.code },
            update: {},
            create: {
              code: def.code,
              name: def.name,
              badge: def.badge,
              description: def.description,
              estimatedTransit: def.estimatedTransit,
              pricingType: def.pricingType,
              rate: new Prisma.Decimal(def.rate),
              minCharge: def.minCharge ? new Prisma.Decimal(def.minCharge) : null,
              maxCharge: def.maxCharge ? new Prisma.Decimal(def.maxCharge) : null,
              isActive: def.isActive,
              sortOrder: def.sortOrder,
            },
          });
        }
        this.logger.log('Default freight shipping methods successfully seeded.');
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown seed error';
      this.logger.warn(`Could not seed default shipping methods: ${message}`);
    }
  }

  /**
   * Public/Customer facing: retrieves all active shipping methods
   */
  async findAllActive() {
    await this.seedDefaultsIfEmpty();

    const fetcher = async () => {
      const methods = await this.prisma.shippingMethod.findMany({
        where: { isActive: true },
        orderBy: { sortOrder: 'asc' },
      });
      return methods.map((m) => this.serializeMethod(m));
    };

    if (this.cacheService) {
      return this.cacheService.getOrSet('shipping-methods:active', fetcher, { ttlSeconds: 120 });
    }
    return fetcher();
  }

  /**
   * Admin facing: retrieves all shipping methods (active and inactive) with order stats
   */
  async findAllAdmin() {
    await this.seedDefaultsIfEmpty();

    const methods = await this.prisma.shippingMethod.findMany({
      orderBy: { sortOrder: 'asc' },
      include: {
        _count: {
          select: { orders: true },
        },
      },
    });

    return methods.map((m) => ({
      ...this.serializeMethod(m),
      orderCount: m._count.orders,
    }));
  }

  /**
   * Find single shipping method by ID or code
   */
  async findOne(idOrCode: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrCode);

    const method = await this.prisma.shippingMethod.findFirst({
      where: isUuid ? { id: idOrCode } : { code: idOrCode },
      include: {
        _count: {
          select: { orders: true },
        },
      },
    });

    if (!method) {
      throw new NotFoundException(`Shipping method "${idOrCode}" not found`);
    }

    return {
      ...this.serializeMethod(method),
      orderCount: method._count.orders,
    };
  }

  /**
   * Admin creates a new shipping method
   */
  async create(dto: CreateShippingMethodDto) {
    const existing = await this.prisma.shippingMethod.findUnique({
      where: { code: dto.code.trim().toLowerCase() },
    });

    if (existing) {
      throw new ConflictException(`Shipping method with code "${dto.code}" already exists`);
    }

    const minCharge = dto.minCharge ?? null;
    const maxCharge = dto.maxCharge ?? null;
    this.assertValidPricing(dto.pricingType, dto.rate, minCharge, maxCharge);

    const created = await this.prisma.shippingMethod.create({
      data: {
        code: dto.code.trim().toLowerCase(),
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        badge: dto.badge?.trim() || null,
        estimatedTransit: dto.estimatedTransit?.trim() || null,
        pricingType: dto.pricingType,
        rate: new Prisma.Decimal(dto.rate),
        minCharge: minCharge !== null ? new Prisma.Decimal(minCharge) : null,
        maxCharge: maxCharge !== null ? new Prisma.Decimal(maxCharge) : null,
        isActive: dto.isActive !== undefined ? dto.isActive : true,
        sortOrder: dto.sortOrder !== undefined ? dto.sortOrder : 0,
      },
    });

    await this.invalidateCache();
    return this.serializeMethod(created);
  }

  /**
   * Admin updates an existing shipping method
   */
  async update(id: string, dto: UpdateShippingMethodDto) {
    const existing = await this.prisma.shippingMethod.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`Shipping method #${id} not found`);
    }

    // Validate the resulting configuration (incoming changes merged over stored values)
    const nextPricingType = dto.pricingType ?? existing.pricingType;
    const nextRate = dto.rate ?? Number(existing.rate);
    const nextMin =
      dto.minCharge !== undefined ? dto.minCharge : existing.minCharge !== null ? Number(existing.minCharge) : null;
    const nextMax =
      dto.maxCharge !== undefined ? dto.maxCharge : existing.maxCharge !== null ? Number(existing.maxCharge) : null;
    this.assertValidPricing(nextPricingType, nextRate, nextMin, nextMax);

    const updateData: Prisma.ShippingMethodUpdateInput = {};

    if (dto.name !== undefined) updateData.name = dto.name.trim();
    if (dto.description !== undefined) updateData.description = dto.description.trim() || null;
    if (dto.badge !== undefined) updateData.badge = dto.badge.trim() || null;
    if (dto.estimatedTransit !== undefined) updateData.estimatedTransit = dto.estimatedTransit.trim() || null;
    if (dto.pricingType !== undefined) updateData.pricingType = dto.pricingType;
    if (dto.rate !== undefined) updateData.rate = new Prisma.Decimal(dto.rate);
    if (dto.minCharge !== undefined) {
      updateData.minCharge = dto.minCharge !== null ? new Prisma.Decimal(dto.minCharge) : null;
    }
    if (dto.maxCharge !== undefined) {
      updateData.maxCharge = dto.maxCharge !== null ? new Prisma.Decimal(dto.maxCharge) : null;
    }
    if (dto.isActive !== undefined) updateData.isActive = dto.isActive;
    if (dto.sortOrder !== undefined) updateData.sortOrder = dto.sortOrder;

    const updated = await this.prisma.shippingMethod.update({
      where: { id },
      data: updateData,
    });

    await this.invalidateCache();
    return this.serializeMethod(updated);
  }

  /**
   * Delete or soft-deactivate a shipping method
   */
  async remove(id: string) {
    const existing = await this.prisma.shippingMethod.findUnique({
      where: { id },
      include: { _count: { select: { orders: true } } },
    });

    if (!existing) {
      throw new NotFoundException(`Shipping method #${id} not found`);
    }

    // If historical orders reference this method, deactivate rather than hard deleting
    if (existing._count.orders > 0) {
      const deactivated = await this.prisma.shippingMethod.update({
        where: { id },
        data: { isActive: false },
      });
      await this.invalidateCache();
      return {
        message: 'Shipping method is referenced by existing orders and was marked inactive.',
        method: this.serializeMethod(deactivated),
        deactivated: true,
      };
    }

    await this.prisma.shippingMethod.delete({
      where: { id },
    });

    await this.invalidateCache();
    return {
      message: 'Shipping method deleted successfully.',
      deactivated: false,
    };
  }

  /**
   * Dynamic calculation engine: computes shipping rates for all active methods given an order subtotal
   */
  async calculate(dto: CalculateShippingDto): Promise<CalculatedShippingMethodResult[]> {
    const methods = await this.findAllActive();
    const subtotal = Math.max(0, Number(dto.subtotal));

    return methods.map((m) => {
      const { cost, breakdown } = computeShippingCost(m, subtotal);
      return {
        ...m,
        calculatedPrice: cost,
        calculationBreakdown: breakdown,
      };
    });
  }

  /**
   * Enforces pricing business rules that span multiple fields:
   * - percentage rates must be within 0–100%
   * - min floor must not exceed max ceiling
   */
  private assertValidPricing(
    pricingType: ShippingPricingType,
    rate: number,
    minCharge: number | null,
    maxCharge: number | null,
  ): void {
    if (pricingType === ShippingPricingType.percentage && rate > MAX_SHIPPING_PERCENTAGE) {
      throw new BadRequestException(`Percentage rate cannot exceed ${MAX_SHIPPING_PERCENTAGE}%`);
    }
    if (minCharge !== null && maxCharge !== null && minCharge > maxCharge) {
      throw new BadRequestException('Minimum charge cannot be greater than maximum charge');
    }
  }

  /**
   * Helper to format Prisma Decimal fields into standard JSON numbers
   */
  private serializeMethod(method: {
    id: string;
    code: string;
    name: string;
    description: string | null;
    badge: string | null;
    estimatedTransit: string | null;
    pricingType: ShippingPricingType;
    rate: Prisma.Decimal | number;
    minCharge: Prisma.Decimal | number | null;
    maxCharge: Prisma.Decimal | number | null;
    isActive: boolean;
    sortOrder: number;
    createdAt?: Date;
    updatedAt?: Date;
  }) {
    return {
      id: method.id,
      code: method.code,
      name: method.name,
      description: method.description,
      badge: method.badge,
      estimatedTransit: method.estimatedTransit,
      pricingType: method.pricingType,
      rate: Number(method.rate),
      minCharge: method.minCharge !== null ? Number(method.minCharge) : null,
      maxCharge: method.maxCharge !== null ? Number(method.maxCharge) : null,
      isActive: method.isActive,
      sortOrder: method.sortOrder,
      createdAt: method.createdAt,
      updatedAt: method.updatedAt,
    };
  }

  private async invalidateCache() {
    if (this.cacheService) {
      await this.cacheService.del('shipping-methods:active');
    }
  }
}
