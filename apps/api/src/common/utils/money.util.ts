/**
 * Centralized monetary precision, currency enforcement, and arithmetic utility.
 *
 * Rules:
 * 1. USD is the ONLY platform transaction currency.
 * 2. All monetary amounts must be rounded to cents (2 decimal places) using roundMoney.
 * 3. Never accumulate raw floating-point arithmetic across financial components.
 */

export const PLATFORM_CURRENCY = 'USD' as const;
export const PLATFORM_CURRENCY_SYMBOL = '$' as const;

export const SUPPORTED_CURRENCIES = [PLATFORM_CURRENCY] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

/**
 * Rounds a monetary amount to 2 decimal places (cents precision).
 * Uses Number.EPSILON to guard against IEEE 754 binary floating point representation drifts
 * (e.g., 53.625, 1.005).
 */
export function roundMoney(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  const factor = 100;
  return Math.round((amount + Number.EPSILON) * factor) / factor;
}

/**
 * Adds multiple monetary amounts with cents-precision rounding.
 */
export function addMoney(...amounts: number[]): number {
  const sum = amounts.reduce((acc, val) => acc + (Number.isFinite(val) ? val : 0), 0);
  return roundMoney(sum);
}

/**
 * Subtracts subtrahends from minuend with cents-precision rounding.
 */
export function subtractMoney(minuend: number, ...subtrahends: number[]): number {
  const safeMinuend = Number.isFinite(minuend) ? minuend : 0;
  const totalSubtrahend = subtrahends.reduce((acc, val) => acc + (Number.isFinite(val) ? val : 0), 0);
  return roundMoney(safeMinuend - totalSubtrahend);
}

/**
 * Multiplies an amount by a factor (e.g. tax rate or quantity) with cents-precision rounding.
 */
export function multiplyMoney(amount: number, factor: number): number {
  if (!Number.isFinite(amount) || !Number.isFinite(factor)) return 0;
  return roundMoney(amount * factor);
}

/**
 * Validates whether a currency code is supported by the platform.
 */
export function isSupportedCurrency(code?: string | null): boolean {
  if (!code) return false;
  return code.trim().toUpperCase() === PLATFORM_CURRENCY;
}

/**
 * Enforces USD currency, defaulting or throwing if unsupported.
 */
export function enforceUSD(code?: string | null): typeof PLATFORM_CURRENCY {
  if (!code || !code.trim()) return PLATFORM_CURRENCY;
  const normalized = code.trim().toUpperCase();
  if (normalized !== PLATFORM_CURRENCY) {
    throw new Error(
      `Unsupported currency "${code}". LiquidationPort processes all transactions exclusively in USD.`
    );
  }
  return PLATFORM_CURRENCY;
}

/**
 * Formats a monetary number into standard USD representation.
 * Examples:
 *   formatUSD(828.63) -> "$828.63"
 *   formatUSD(828.63, { showCode: true }) -> "$828.63 USD"
 */
export function formatUSD(
  amount: number,
  options?: { showCode?: boolean }
): string {
  const rounded = roundMoney(amount);
  const formatted = rounded.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return options?.showCode ? `$${formatted} USD` : `$${formatted}`;
}

