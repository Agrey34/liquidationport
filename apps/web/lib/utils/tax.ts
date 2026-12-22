/**
 * Destination-based Tax Calculation Utility for Frontend Checkout.
 * Mirrors the authoritative backend tax engine to ensure quoted checkout
 * previews match authoritative backend snapshots exactly down to the cent.
 */

export interface TaxJurisdiction {
  countryCode: string;
  countryName: string;
  rate: number;
  taxName: string;
  isShippingTaxable?: boolean;
  stateRates?: Record<string, number>;
}

export const FRONTEND_TAX_JURISDICTIONS: Record<string, TaxJurisdiction> = {
  US: {
    countryCode: 'US',
    countryName: 'United States',
    rate: 0.0825, // 8.25% commercial sales tax
    taxName: 'Commercial Sales Tax (8.25%)',
    isShippingTaxable: false,
    stateRates: {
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
    rate: 0.20,
    taxName: 'UK VAT (20%)',
    isShippingTaxable: true,
  },
  CM: {
    countryCode: 'CM',
    countryName: 'Cameroon',
    rate: 0.1925,
    taxName: 'Cameroon TVA (19.25%)',
    isShippingTaxable: false,
  },
  CA: {
    countryCode: 'CA',
    countryName: 'Canada',
    rate: 0.05,
    taxName: 'Canada GST (5%)',
    isShippingTaxable: false,
    stateRates: {
      ON: 0.13,
      BC: 0.12,
      QC: 0.14975,
      AB: 0.05,
    },
  },
};

export const DEFAULT_TAX_JURISDICTION = FRONTEND_TAX_JURISDICTIONS.US;

export function resolveTaxJurisdiction(countryInput?: string | null): TaxJurisdiction {
  if (!countryInput || !countryInput.trim()) {
    return DEFAULT_TAX_JURISDICTION;
  }
  const raw = countryInput.trim().toUpperCase();
  if (raw === 'US' || raw === 'USA' || raw === 'UNITED STATES' || raw === 'UNITED STATES OF AMERICA') {
    return FRONTEND_TAX_JURISDICTIONS.US;
  }
  if (raw === 'GB' || raw === 'UK' || raw === 'UNITED KINGDOM' || raw === 'GREAT BRITAIN' || raw === 'ENGLAND') {
    return FRONTEND_TAX_JURISDICTIONS.GB;
  }
  if (raw === 'CM' || raw === 'CMR' || raw === 'CAMEROON' || raw === 'CAMEROUN') {
    return FRONTEND_TAX_JURISDICTIONS.CM;
  }
  if (raw === 'CA' || raw === 'CAN' || raw === 'CANADA') {
    return FRONTEND_TAX_JURISDICTIONS.CA;
  }
  return DEFAULT_TAX_JURISDICTION;
}

export function computeFrontendTax(params: {
  subtotal: number;
  discount?: number;
  shippingCost?: number;
  country?: string | null;
  state?: string | null;
}): {
  taxableAmount: number;
  taxRate: number;
  taxName: string;
  taxAmount: number;
  shippingTax: number;
  totalTax: number;
} {
  const { subtotal, discount = 0, shippingCost = 0, country, state } = params;
  const jurisdiction = resolveTaxJurisdiction(country);
  let rate = jurisdiction.rate;

  if (state && jurisdiction.stateRates) {
    const s = state.trim().toUpperCase();
    if (jurisdiction.stateRates[s] !== undefined) {
      rate = jurisdiction.stateRates[s];
    }
  }

  const taxableAmount = Math.max(0, Math.round((subtotal - discount) * 100) / 100);
  const merchandiseTax = Math.round((taxableAmount * rate + Number.EPSILON) * 100) / 100;

  let shippingTax = 0;
  if (jurisdiction.isShippingTaxable && shippingCost > 0) {
    shippingTax = Math.round((shippingCost * rate + Number.EPSILON) * 100) / 100;
  }

  const totalTax = Math.round((merchandiseTax + shippingTax) * 100) / 100;

  return {
    taxableAmount,
    taxRate: rate,
    taxName: jurisdiction.taxName,
    taxAmount: merchandiseTax,
    shippingTax,
    totalTax,
  };
}

