/**
 * Universal platform currency formatting and consistency utility.
 *
 * Architectural Rule:
 * USD is the universal transaction currency across LiquidationPort.
 * All prices, subtotals, taxes, shipping fees, and totals are represented in USD.
 */

export const PLATFORM_CURRENCY = 'USD' as const;
export const PLATFORM_CURRENCY_SYMBOL = '$' as const;

export interface FormatCurrencyOptions {
  /** Include the currency code (e.g. "$1,234.56 USD") */
  showCode?: boolean;
  /** Explicit minimum fraction digits (default: 2) */
  minimumFractionDigits?: number;
  /** Explicit maximum fraction digits (default: 2) */
  maximumFractionDigits?: number;
}

/**
 * Formats any monetary amount to standard USD format with cents precision.
 * Guarantees consistent decimal precision and prevents floating-point artifact display.
 *
 * Examples:
 *   formatUSD(828.63) -> "$828.63"
 *   formatUSD(828.63, { showCode: true }) -> "$828.63 USD"
 *   formatUSD(null) -> "$0.00"
 */
export function formatUSD(
  amount: number | string | null | undefined,
  options?: FormatCurrencyOptions
): string {
  const num = typeof amount === 'string' ? parseFloat(amount) : (amount ?? 0);
  const safeNum = Number.isFinite(num) ? num : 0;

  const minDigits = options?.minimumFractionDigits ?? 2;
  const maxDigits = options?.maximumFractionDigits ?? 2;

  const formatted = safeNum.toLocaleString('en-US', {
    minimumFractionDigits: minDigits,
    maximumFractionDigits: maxDigits,
  });

  if (options?.showCode) {
    return `$${formatted} USD`;
  }
  return `$${formatted}`;
}

/**
 * Alias for formatUSD to ensure global consistency across components.
 */
export const formatMoney = formatUSD;

