import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { CreateCouponDto, CartItemCheckDto, CouponScope } from './dto/coupon.dto';
import { Prisma } from '@prisma/client';

export interface CouponCalculationResult {
  valid: boolean;
  coupon: {
    id: string;
    code: string;
    type: string;
    discount: number;
    scope: CouponScope;
    productIds: string[];
    categoryIds: string[];
  };
  eligibleSubtotal?: number;
  discountAmount?: number;
  eligibleVariantIds?: string[];
  appliedScope?: CouponScope;
}

@Injectable()
export class CouponsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(createCouponDto: CreateCouponDto) {
    const code = createCouponDto.code.trim().toUpperCase();
    const scope = createCouponDto.scope ?? CouponScope.all_products;

    const existing = await this.prisma.coupon.findUnique({
      where: { code },
    });

    if (existing) {
      throw new ConflictException(`Coupon code "${code}" already exists`);
    }

    const rawProductIds = createCouponDto.productIds ?? [];
    const rawCategoryIds = createCouponDto.categoryIds ?? [];

    const productIds = Array.from(new Set(rawProductIds));
    const categoryIds = Array.from(new Set(rawCategoryIds));

    // Validation based on Scope
    if (scope === CouponScope.selected_products) {
      if (productIds.length === 0) {
        throw new BadRequestException('At least one product must be selected for product targeting');
      }
      const existingProducts = await this.prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true },
      });
      if (existingProducts.length !== productIds.length) {
        throw new BadRequestException('One or more selected products do not exist');
      }
    } else if (scope === CouponScope.selected_categories) {
      if (categoryIds.length === 0) {
        throw new BadRequestException('At least one category must be selected for category targeting');
      }
      const existingCategories = await this.prisma.category.findMany({
        where: { id: { in: categoryIds } },
        select: { id: true },
      });
      if (existingCategories.length !== categoryIds.length) {
        throw new BadRequestException('One or more selected categories do not exist');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const coupon = await tx.coupon.create({
        data: {
          code,
          discount: new Prisma.Decimal(createCouponDto.discount),
          type: createCouponDto.type,
          scope,
          expiresAt: createCouponDto.expiresAt ? new Date(createCouponDto.expiresAt) : null,
          usageLimit: createCouponDto.usageLimit ? Number(createCouponDto.usageLimit) : null,
        },
      });

      if (scope === CouponScope.selected_products && productIds.length > 0) {
        await tx.couponProduct.createMany({
          data: productIds.map((productId) => ({
            couponId: coupon.id,
            productId,
          })),
        });
      } else if (scope === CouponScope.selected_categories && categoryIds.length > 0) {
        await tx.couponCategory.createMany({
          data: categoryIds.map((categoryId) => ({
            couponId: coupon.id,
            categoryId,
          })),
        });
      }

      return tx.coupon.findUniqueOrThrow({
        where: { id: coupon.id },
        include: {
          products: {
            include: {
              product: {
                select: { id: true, name: true, slug: true },
              },
            },
          },
          categories: {
            include: {
              category: {
                select: { id: true, name: true, slug: true },
              },
            },
          },
          _count: {
            select: {
              usages: true,
              products: true,
              categories: true,
            },
          },
        },
      });
    });
  }

  async findAll(search?: string) {
    const where: Prisma.CouponWhereInput = {};
    if (search?.trim()) {
      where.code = { contains: search.trim(), mode: 'insensitive' };
    }

    const coupons = await this.prisma.coupon.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        _count: {
          select: {
            usages: true,
            products: true,
            categories: true,
          },
        },
        products: {
          include: {
            product: {
              select: { id: true, name: true, slug: true },
            },
          },
        },
        categories: {
          include: {
            category: {
              select: { id: true, name: true, slug: true },
            },
          },
        },
      },
    });

    const now = new Date();
    let totalUsages = 0;
    let activePromotions = 0;

    const data = coupons.map((coupon) => {
      const used = coupon._count?.usages || 0;
      totalUsages += used;

      const isExpiredByDate = coupon.expiresAt ? new Date(coupon.expiresAt) < now : false;
      const isExpiredByLimit = coupon.usageLimit ? used >= coupon.usageLimit : false;
      const status: 'Active' | 'Expired' = isExpiredByDate || isExpiredByLimit ? 'Expired' : 'Active';

      if (status === 'Active') {
        activePromotions++;
      }

      return {
        id: coupon.id,
        code: coupon.code,
        type: coupon.type,
        scope: coupon.scope,
        discount: Number(coupon.discount),
        usageLimit: coupon.usageLimit,
        used,
        productCount: coupon._count?.products || 0,
        categoryCount: coupon._count?.categories || 0,
        products: coupon.products.map((p) => ({
          id: p.productId,
          name: p.product.name,
          slug: p.product.slug,
        })),
        categories: coupon.categories.map((c) => ({
          id: c.categoryId,
          name: c.category.name,
          slug: c.category.slug,
        })),
        expires: coupon.expiresAt ? new Date(coupon.expiresAt).toISOString().split('T')[0] : null,
        status,
        createdAt: coupon.createdAt ? new Date(coupon.createdAt).toISOString() : new Date().toISOString(),
      };
    });

    return {
      data,
      kpis: {
        activePromotions,
        totalUsages,
        totalCoupons: coupons.length,
      },
    };
  }

  async findOne(id: string) {
    const coupon = await this.prisma.coupon.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            usages: true,
            products: true,
            categories: true,
          },
        },
        products: {
          include: {
            product: {
              select: { id: true, name: true, slug: true },
            },
          },
        },
        categories: {
          include: {
            category: {
              select: { id: true, name: true, slug: true },
            },
          },
        },
      },
    });

    if (!coupon) throw new NotFoundException('Coupon not found');
    return coupon;
  }

  async remove(id: string) {
    const coupon = await this.prisma.coupon.findUnique({ where: { id } });
    if (!coupon) throw new NotFoundException('Coupon not found');

    return this.prisma.coupon.delete({ where: { id } });
  }

  async validateCoupon(
    rawCode: string,
    userId?: string | null,
    items?: CartItemCheckDto[],
  ): Promise<CouponCalculationResult> {
    const code = rawCode.trim().toUpperCase();
    const coupon = await this.prisma.coupon.findUnique({
      where: { code },
      include: {
        _count: { select: { usages: true } },
        products: { select: { productId: true } },
        categories: { select: { categoryId: true } },
      },
    });

    if (!coupon) {
      throw new NotFoundException('Invalid coupon code');
    }

    if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
      throw new BadRequestException('Coupon has expired');
    }

    if (coupon.usageLimit && coupon._count.usages >= coupon.usageLimit) {
      throw new BadRequestException('Coupon usage limit reached');
    }

    if (userId) {
      const hasUsed = await this.prisma.couponUsage.findUnique({
        where: {
          couponId_userId: {
            couponId: coupon.id,
            userId,
          },
        },
      });

      if (hasUsed) {
        throw new BadRequestException('You have already used this coupon');
      }
    }

    const targetedProductIds = coupon.products.map((p) => p.productId);
    const targetedCategoryIds = coupon.categories.map((c) => c.categoryId);

    // If no cart items are supplied, return baseline validity
    if (!items || items.length === 0) {
      return {
        valid: true,
        coupon: {
          id: coupon.id,
          code: coupon.code,
          type: coupon.type,
          discount: Number(coupon.discount),
          scope: coupon.scope as CouponScope,
          productIds: targetedProductIds,
          categoryIds: targetedCategoryIds,
        },
        appliedScope: coupon.scope as CouponScope,
      };
    }

    // Evaluate items against scope
    const variantIds = items.map((i) => i.variantId);
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: variantIds } },
      include: {
        product: {
          select: { id: true, categoryId: true, name: true },
        },
      },
    });

    const variantMap = new Map(variants.map((v) => [v.id, v]));

    let eligibleSubtotal = 0;
    const eligibleVariantIds: string[] = [];

    for (const item of items) {
      const variant = variantMap.get(item.variantId);
      if (!variant) continue;

      let isEligible = false;
      if (coupon.scope === CouponScope.all_products) {
        isEligible = true;
      } else if (coupon.scope === CouponScope.selected_products) {
        isEligible = targetedProductIds.includes(variant.product.id);
      } else if (coupon.scope === CouponScope.selected_categories) {
        isEligible =
          variant.product.categoryId !== null && targetedCategoryIds.includes(variant.product.categoryId);
      }

      if (isEligible) {
        eligibleVariantIds.push(variant.id);
        eligibleSubtotal += Number(variant.price) * item.quantity;
      }
    }

    if (eligibleVariantIds.length === 0 || eligibleSubtotal <= 0) {
      throw new BadRequestException('Coupon is not applicable to any items in your cart');
    }

    // Server-side calculation of discount
    let discountAmount = 0;
    if (coupon.type === 'percentage') {
      discountAmount = Math.round(((eligibleSubtotal * Number(coupon.discount)) / 100) * 100) / 100;
    } else {
      // Fixed discount capped at eligible subtotal
      discountAmount = Math.min(Number(coupon.discount), eligibleSubtotal);
    }

    return {
      valid: true,
      coupon: {
        id: coupon.id,
        code: coupon.code,
        type: coupon.type,
        discount: Number(coupon.discount),
        scope: coupon.scope as CouponScope,
        productIds: targetedProductIds,
        categoryIds: targetedCategoryIds,
      },
      eligibleSubtotal: Math.round(eligibleSubtotal * 100) / 100,
      discountAmount: Math.round(discountAmount * 100) / 100,
      eligibleVariantIds,
      appliedScope: coupon.scope as CouponScope,
    };
  }
}
