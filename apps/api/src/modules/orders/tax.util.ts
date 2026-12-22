import { roundMoney, addMoney } from '../../common/utils/money.util';

export interface TaxJurisdictionRule {
  countryCode: string;
  countryName: string;
  defaultRate: number;
  taxName: string;
  isShippingTaxable?: boolean;
  stateRates?: Record<string, number>;
}

/**
 * Authoritative destination-based tax jurisdiction rules.
 * All tax calculations produce amounts in USD.
 */
export const TAX_JURISDICTIONS: Record<string, TaxJurisdictionRule> = {
  US: {
    countryCode: 'US',
    countryName: 'United States',
    defaultRate: 0.0825, // 8.25% commercial sales tax
    taxName: 'Commercial Sales Tax (8.25%)',
    isShippingTaxable: false,
    stateRates: {
      // 0% Sales Tax States (NOMAD states - legitimate 0% tax jurisdictions)
      OR: 0.00,
      NH: 0.00,
      DE: 0.00,
      MT: 0.00,
      AK: 0.00,
      // Standard commercial rate states
      CA: 0.0725,
      TX: 0.0825,
      NY: 0.08875,
      FL: 0.06,
      IL: 0.0875,
      PA: 0.06,
      WA: 0.065,
    },
  },
  GB: {
    countryCode: 'GB',
    countryName: 'United Kingdom',
    defaultRate: 0.20, // 20.00% UK VAT
    taxName: 'UK VAT (20%)',
    isShippingTaxable: true,
  },
  CM: {
    countryCode: 'CM',
    countryName: 'Cameroon',
    defaultRate: 0.1925, // 19.25% Cameroon TVA / VAT
    taxName: 'Cameroon TVA (19.25%)',
    isShippingTaxable: false,
  },
  CA: {
    countryCode: 'CA',
    countryName: 'Canada',
    defaultRate: 0.05, // 5.00% Federal GST
    taxName: 'Canada GST (5%)',
    isShippingTaxable: false,
    stateRates: {
      ON: 0.13, // HST
      BC: 0.12, // GST + PST
      QC: 0.14975, // GST + QST
      AB: 0.05, // GST only
    },
  },
};

/**
 * Parses country and state from an address string if explicitly present.
 */
export function extractAddressInfo(address?: string | null): { country: string | null; state: string | null } {
  if (!address || !address.trim()) return { country: null, state: null };

  const parts = address.split(',').map((p) => p.trim());
  let country: string | null = null;
  let state: string | null = null;

  const lastPart = parts[parts.length - 1];
  const upperLast = lastPart.toUpperCase();

  if (
    upperLast === 'USA' ||
    upperLast === 'US' ||
    upperLast === 'UNITED STATES' ||
    upperLast === 'UNITED STATES OF AMERICA'
  ) {
    country = 'United States';
    if (parts.length >= 2) {
      const statePart = parts[parts.length - 2];
      const match = statePart.match(/\b([A-Z]{2})\b/);
      if (match) state = match[1];
    }
  } else if (
    upperLast === 'GB' ||
    upperLast === 'UK' ||
    upperLast === 'UNITED KINGDOM' ||
    upperLast === 'ENGLAND'
  ) {
    country = 'United Kingdom';
  } else if (
    upperLast === 'CM' ||
    upperLast === 'CMR' ||
    upperLast === 'CAMEROON' ||
    upperLast === 'CAMEROUN'
  ) {
    country = 'Cameroon';
  } else if (upperLast === 'CA' || upperLast === 'CAN' || upperLast === 'CANADA') {
    country = 'Canada';
    if (parts.length >= 2) {
      const statePart = parts[parts.length - 2];
      const match = statePart.match(/\b([A-Z]{2})\b/);
      if (match) state = match[1];
    }
  }

  return { country, state };
}

/**
 * Resolves the applicable tax jurisdiction from a country string.
 * Returns null if no country is provided (e.g. warehouse lot pickup or unspecified destination).
 */
export function resolveTaxJurisdiction(countryInput?: string | null): TaxJurisdictionRule | null {
  if (!countryInput || !countryInput.trim()) {
    return null;
  }

  const raw = countryInput.trim().toUpperCase();

  if (raw === 'US' || raw === 'USA' || raw === 'UNITED STATES' || raw === 'UNITED STATES OF AMERICA') {
    return TAX_JURISDICTIONS.US;
  }
  if (raw === 'GB' || raw === 'UK' || raw === 'UNITED KINGDOM' || raw === 'GREAT BRITAIN' || raw === 'ENGLAND') {
    return TAX_JURISDICTIONS.GB;
  }
  if (raw === 'CM' || raw === 'CMR' || raw === 'CAMEROON' || raw === 'CAMEROUN') {
    return TAX_JURISDICTIONS.CM;
  }
  if (raw === 'CA' || raw === 'CAN' || raw === 'CANADA') {
    return TAX_JURISDICTIONS.CA;
  }

  return TAX_JURISDICTIONS.US;
}

export interface TaxCalculationParams {
  subtotal: number;
  discount?: number;
  shippingCost?: number;
  country?: string | null;
  state?: string | null;
  isTaxExempt?: boolean;
}

export interface TaxCalculationResult {
  taxableAmount: number;
  taxRate: number;
  taxName: string;
  merchandiseTax: number;
  shippingTax: number;
  totalTax: number;
  currency: 'USD';
}

/**
 * Authoritative server-side tax calculation.
 * Produces exact, cents-rounded USD tax amounts with zero floating point drift.
 */
export function calculateOrderTax(params: TaxCalculationParams): TaxCalculationResult {
  const { subtotal, discount = 0, shippingCost = 0, country, state, isTaxExempt } = params;

  if (isTaxExempt || !country || !country.trim()) {
    return {
      taxableAmount: roundMoney(Math.max(0, subtotal - discount)),
      taxRate: 0,
      taxName: isTaxExempt ? 'Tax Exempt' : 'No Tax Applicable',
      merchandiseTax: 0,
      shippingTax: 0,
      totalTax: 0,
      currency: 'USD',
    };
  }

  const jurisdiction = resolveTaxJurisdiction(country);
  if (!jurisdiction) {
    return {
      taxableAmount: roundMoney(Math.max(0, subtotal - discount)),
      taxRate: 0,
      taxName: 'No Tax Applicable',
      merchandiseTax: 0,
      shippingTax: 0,
      totalTax: 0,
      currency: 'USD',
    };
  }

  let rate = jurisdiction.defaultRate;
  let taxName = jurisdiction.taxName;

  // Resolve state/province overrides if available
  if (state && jurisdiction.stateRates) {
    const stateKey = state.trim().toUpperCase();
    if (jurisdiction.stateRates[stateKey] !== undefined) {
      rate = jurisdiction.stateRates[stateKey];
      if (rate === 0) {
        taxName = `${jurisdiction.countryName} (${stateKey} 0% Tax Jurisdiction)`;
      } else {
        taxName = `${jurisdiction.countryName} (${stateKey} ${(rate * 100).toFixed(2)}%)`;
      }
    }
  }

  const taxableAmount = roundMoney(Math.max(0, subtotal - discount));
  const merchandiseTax = roundMoney(taxableAmount * rate);

  let shippingTax = 0;
  if (jurisdiction.isShippingTaxable && shippingCost > 0) {
    shippingTax = roundMoney(shippingCost * rate);
  }

  const totalTax = addMoney(merchandiseTax, shippingTax);

  return {
    taxableAmount,
    taxRate: rate,
    taxName,
    merchandiseTax,
    shippingTax,
    totalTax,
    currency: 'USD',
  };
}
