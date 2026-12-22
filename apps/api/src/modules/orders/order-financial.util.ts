import { roundMoney, PLATFORM_CURRENCY } from '../../common/utils/money.util';
import { calculateOrderTax, TaxCalculationResult } from './tax.util';

export interface FinancialItemInput {
  unitPrice: number;
  quantity: number;
}

export interface ComputeOrderFinancialsInput {
  items: FinancialItemInput[];
  shippingCost?: number;
  discount?: number;
  destinationCountry?: string | null;
  destinationState?: string | null;
  isTaxExempt?: boolean;
}

export interface ComputedOrderFinancials {
  subtotal: number;
  discount: number;
  taxableSubtotal: number;
  shippingCost: number;
  tax: number;
  taxRate: number;
  taxName: string;
  total: number;
  currency: typeof PLATFORM_CURRENCY;
  currencyCode: typeof PLATFORM_CURRENCY;
  taxBreakdown: TaxCalculationResult;
}

/**
 * Single source of truth for all order financial arithmetic in LiquidationPort.
 *
 * Guarantees:
 * 1. USD is the authoritative currency.
 * 2. subtotal, discount, shipping, and tax are all rounded to 2 decimal places (cents).
 * 3. total === subtotal - discount + shipping + tax (no component drift, zero unexplained discrepancies).
 */
export function computeOrderFinancials(input: ComputeOrderFinancialsInput): ComputedOrderFinancials {
  const {
    items,
    shippingCost: rawShipping = 0,
    discount: rawDiscount = 0,
    destinationCountry,
    destinationState,
    isTaxExempt = false,
  } = input;

  // 1. Authoritative Subtotal calculation
  const subtotal = roundMoney(
    items.reduce((acc, it) => {
      const price = roundMoney(Number(it.unitPrice));
      const qty = Math.max(1, Math.floor(Number(it.quantity) || 1));
      return acc + roundMoney(price * qty);
    }, 0)
  );

  // 2. Authoritative Discount calculation (capped at subtotal)
  const discount = roundMoney(Math.min(Math.max(0, rawDiscount), subtotal));
  const taxableSubtotal = roundMoney(Math.max(0, subtotal - discount));

  // 3. Authoritative Shipping Cost
  const shippingCost = roundMoney(Math.max(0, rawShipping));

  // 4. Authoritative Tax calculation
  const taxBreakdown = calculateOrderTax({
    subtotal,
    discount,
    shippingCost,
    country: destinationCountry,
    state: destinationState,
    isTaxExempt,
  });
  const tax = taxBreakdown.totalTax;

  // 5. Authoritative Grand Total
  // total = max(0, subtotal - discount) + shippingCost + tax
  const total = roundMoney(taxableSubtotal + shippingCost + tax);

  return {
    subtotal,
    discount,
    taxableSubtotal,
    shippingCost,
    tax,
    taxRate: taxBreakdown.taxRate,
    taxName: taxBreakdown.taxName,
    total,
    currency: PLATFORM_CURRENCY,
    currencyCode: PLATFORM_CURRENCY,
    taxBreakdown,
  };
}

