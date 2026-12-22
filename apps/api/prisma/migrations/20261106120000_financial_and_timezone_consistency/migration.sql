-- Migration: 20261106120000_financial_and_timezone_consistency.sql
-- Description: Add tax, tax_rate, tax_name to orders, enforce currency DEFAULT 'USD',
--              convert order timestamps to TIMESTAMPTZ, and add user/admin timezone preferences.

BEGIN;

-- 1. Ensure tax columns exist on orders table
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS tax DECIMAL(10, 2) NOT NULL DEFAULT 0.00;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS tax_rate DECIMAL(5, 4) DEFAULT 0.0000;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS tax_name TEXT DEFAULT 'Commercial Sales Tax';

-- 2. Ensure currency column exists and defaults to 'USD'
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'USD';
UPDATE public.orders SET currency = 'USD' WHERE currency IS NULL OR currency = '';
ALTER TABLE public.orders ALTER COLUMN currency SET DEFAULT 'USD';

-- 3. Convert orders created_at and updated_at to TIMESTAMPTZ (preserving UTC instants)
ALTER TABLE public.orders ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC';
ALTER TABLE public.orders ALTER COLUMN updated_at TYPE TIMESTAMPTZ USING updated_at AT TIME ZONE 'UTC';

-- 4. Add timezone preference columns to users and admins
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'UTC';
ALTER TABLE public.admins ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'UTC';

COMMENT ON COLUMN public.orders.tax IS 'Authoritative sales or value-added tax amount in USD (cents precision).';
COMMENT ON COLUMN public.orders.tax_rate IS 'Snapshotted tax rate at the time of order creation (e.g. 0.0825).';
COMMENT ON COLUMN public.orders.tax_name IS 'Jurisdiction tax label (e.g. Commercial Sales Tax, UK VAT, Cameroon TVA).';
COMMENT ON COLUMN public.orders.currency IS 'Universal platform transaction currency (always USD).';

COMMIT;

