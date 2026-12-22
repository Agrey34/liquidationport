-- Migration: 20261101120000_add_order_number.sql
-- Description: Introduce a short, customer-facing order reference (LP-XXXXXXXX)
--              stored in public.orders.order_number. The UUID primary key and every
--              foreign-key relationship (order_items, payments, shipments,
--              order_status_history, ...) are left untouched.
--
-- Format:   'LP-' + 8 characters from the unambiguous alphabet
--           23456789ABCDEFGHJKMNPQRSTUVWXYZ  (no 0/O, 1/I/L)
-- Source:   New orders receive their number from the NestJS backend
--           (apps/api/src/modules/orders/order-number.util.ts).
--           This migration only backfills pre-existing rows.
-- Safety:   Additive and idempotent. Runs in a single transaction holding a lock
--           that blocks concurrent order inserts until the backfill + constraints
--           are in place, so no row can be left without a number.

BEGIN;

-- 1. Block concurrent writes to orders for the duration of the migration (reads still allowed)
LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE;

-- 2. Add the nullable column first so it can be backfilled
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS order_number TEXT;

-- 3. Backfill existing orders with cryptographically random, unique order numbers.
--    gen_random_uuid() is backed by pg_strong_random(); bytes 6 and 8 are skipped
--    because they carry the fixed UUID version/variant bits. Bytes >= 248 are
--    rejected to remove modulo bias (248 = 8 * 31).
DO $$
DECLARE
  alphabet CONSTANT TEXT := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  rec RECORD;
  candidate TEXT;
  rnd BYTEA;
  b INT;
  idx INT;
BEGIN
  FOR rec IN
    SELECT id FROM public.orders WHERE order_number IS NULL ORDER BY created_at
  LOOP
    LOOP
      candidate := 'LP-';
      WHILE length(candidate) < 11 LOOP
        rnd := uuid_send(gen_random_uuid());
        FOR idx IN 0..15 LOOP
          CONTINUE WHEN idx IN (6, 8);
          b := get_byte(rnd, idx);
          CONTINUE WHEN b >= 248;
          candidate := candidate || substr(alphabet, (b % 31) + 1, 1);
          EXIT WHEN length(candidate) = 11;
        END LOOP;
      END LOOP;
      -- Retry on the (astronomically unlikely) collision
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM public.orders WHERE order_number = candidate
      );
    END LOOP;

    UPDATE public.orders SET order_number = candidate WHERE id = rec.id;
  END LOOP;
END $$;

-- 4. Enforce presence, uniqueness and format at the database level
ALTER TABLE public.orders ALTER COLUMN order_number SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS orders_order_number_key
  ON public.orders (order_number);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_order_number_format_chk'
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_order_number_format_chk
      CHECK (order_number ~ '^LP-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$');
  END IF;
END $$;

-- 5. Prevent the reference from ever changing once assigned
CREATE OR REPLACE FUNCTION public.prevent_order_number_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.order_number IS DISTINCT FROM OLD.order_number THEN
    RAISE EXCEPTION 'order_number is immutable (order %)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_order_number_change() FROM PUBLIC;

DROP TRIGGER IF EXISTS orders_order_number_immutable ON public.orders;
CREATE TRIGGER orders_order_number_immutable
  BEFORE UPDATE OF order_number ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_order_number_change();

COMMENT ON COLUMN public.orders.order_number IS
  'Customer-facing order reference (LP-XXXXXXXX). Immutable. Internal relations use orders.id (UUID).';

COMMIT;

