import { ShippingPricingType } from '@prisma/client';

export interface ShippingPricingInput {
  pricingType: ShippingPricingType;
  rate: number;
  minCharge: number | null;
  maxCharge: number | null;
}

export interface ShippingPricingResult {
  /** Final charge in dollars, rounded to 2 decimals */
  cost: number;
  /** Human readable explanation of how the charge was derived */
  breakdown: string;
}

/** Upper bound for percentage-based shipping rates */
export const MAX_SHIPPING_PERCENTAGE = 100;

const roundCurrency = (value: number): number => Math.round(value * 100) / 100;

/**
 * Single source of truth for shipping fee calculation.
 *
 * - `fixed`: the admin-defined flat `rate` is charged regardless of cart value.
 * - `percentage`: `rate`% of the merchandise subtotal, clamped to the optional
 *   `minCharge` floor and `maxCharge` ceiling.
 *
 * Used both for quoting (checkout preview) and for the authoritative server-side
 * snapshot at order creation, so quoted and charged amounts never diverge.
 */
export function computeShippingCost(
  method: ShippingPricingInput,
  subtotal: number,
): ShippingPricingResult {
  if (method.pricingType === ShippingPricingType.fixed) {
    const cost = roundCurrency(Math.max(0, method.rate));
    return {
      cost,
      breakdown: cost === 0 ? 'Complimentary' : `$${cost.toFixed(2)} Flat Rate`,
    };
  }

  const safeSubtotal = Number.isFinite(subtotal) ? Math.max(0, subtotal) : 0;
  const rawCharge = (safeSubtotal * method.rate) / 100;

  if (method.minCharge !== null && rawCharge < method.minCharge) {
    return {
      cost: roundCurrency(method.minCharge),
      breakdown: `${method.rate}% ($${rawCharge.toFixed(2)}) capped by min floor $${method.minCharge.toFixed(2)}`,
    };
  }

  if (method.maxCharge !== null && rawCharge > method.maxCharge) {
    return {
      cost: roundCurrency(method.maxCharge),
      breakdown: `${method.rate}% ($${rawCharge.toFixed(2)}) capped by max ceiling $${method.maxCharge.toFixed(2)}`,
    };
  }

  return {
    cost: roundCurrency(rawCharge),
    breakdown: `${method.rate}% of order subtotal ($${safeSubtotal.toFixed(2)})`,
  };
}
