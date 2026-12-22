-- Migration: 20261021100000_secure_rls_and_coupon_permissions.sql
-- Description: Enable RLS on coupon tables, restrict coupon management and public exposure, harden auth trigger functions, and revoke public execution of security-definer routines.

-- ============================================================================
-- 1. ENABLE ROW LEVEL SECURITY ON COUPON TARGETING TABLES
-- ============================================================================
ALTER TABLE public.coupon_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupon_categories ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- 2. RESTRICT COUPON TARGETING POLICIES TO VERIFIED ADMINISTRATORS ONLY
-- ============================================================================
DROP POLICY IF EXISTS "Admins can manage coupon products" ON public.coupon_products;
CREATE POLICY "Admins can manage coupon products"
ON public.coupon_products
FOR ALL
TO authenticated
USING (
  (COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
)
WITH CHECK (
  (COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
);

DROP POLICY IF EXISTS "Admins can manage coupon categories" ON public.coupon_categories;
CREATE POLICY "Admins can manage coupon categories"
ON public.coupon_categories
FOR ALL
TO authenticated
USING (
  (COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
)
WITH CHECK (
  (COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
);

-- ============================================================================
-- 3. REMOVE PUBLIC INFORMATION DISCLOSURE ON COUPONS TABLE
-- ============================================================================
-- Drop public SELECT true policy so unauthenticated callers cannot dump all active/secret coupon codes
DROP POLICY IF EXISTS "Anyone can view coupons" ON public.coupons;

DROP POLICY IF EXISTS "Admins can manage coupons" ON public.coupons;
CREATE POLICY "Admins can manage coupons"
ON public.coupons
FOR ALL
TO authenticated
USING (
  (COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
)
WITH CHECK (
  (COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
);

-- ============================================================================
-- 4. SECURE COUPON USAGE TABLE
-- ============================================================================
-- Existing policy "Users can view own coupon usages" permits customers to view their own records (auth.uid() = user_id).
-- Add administrative management policy so administrators can audit coupon usage.
DROP POLICY IF EXISTS "Admins can view and manage coupon usage" ON public.coupon_usage;
CREATE POLICY "Admins can view and manage coupon usage"
ON public.coupon_usage
FOR ALL
TO authenticated
USING (
  (COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
)
WITH CHECK (
  (COALESCE(((auth.jwt() -> 'app_metadata'::text) ->> 'role'::text), ''::text) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
);

-- ============================================================================
-- 5. PREVENT USERS FROM UPDATING THEIR OWN ROLE VIA DIRECT POSTGREST CALLS
-- ============================================================================
CREATE OR REPLACE FUNCTION public.prevent_user_role_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF NEW.role IS DISTINCT FROM OLD.role THEN
      RAISE EXCEPTION 'Unauthorized: Users cannot modify their own role.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_user_role_escalation ON public.users;
CREATE TRIGGER trg_prevent_user_role_escalation
BEFORE UPDATE ON public.users
FOR EACH ROW
EXECUTE FUNCTION public.prevent_user_role_escalation();

REVOKE EXECUTE ON FUNCTION public.prevent_user_role_escalation() FROM public, anon, authenticated;


-- ============================================================================
-- 6. HARDEN AUTH TRIGGER FUNCTIONS
-- ============================================================================
CREATE OR REPLACE FUNCTION public.handle_before_user_signup()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_phone TEXT;
  v_email TEXT;
  v_existing_id UUID;
  existing_app_role TEXT;
BEGIN
  v_email := lower(new.email);
  v_phone := new.raw_user_meta_data ->> 'phone';

  -- Check if email exists in public.users
  SELECT id INTO v_existing_id FROM public.users WHERE lower(email) = v_email AND id <> new.id LIMIT 1;
  IF v_existing_id IS NOT NULL THEN
    RAISE EXCEPTION 'This email or phone number is already associated with an account.' USING ERRCODE = '23505';
  END IF;

  -- Check if phone exists in public.users
  IF v_phone IS NOT NULL AND v_phone <> '' THEN
    SELECT id INTO v_existing_id FROM public.users WHERE phone = v_phone AND id <> new.id LIMIT 1;
    IF v_existing_id IS NOT NULL THEN
      RAISE EXCEPTION 'This email or phone number is already associated with an account.' USING ERRCODE = '23505';
    END IF;
  END IF;

  -- SECURITY FIX: Do not allow client-supplied user_metadata to assign admin or super_admin roles
  existing_app_role := new.raw_app_meta_data ->> 'role';
  IF existing_app_role IS NULL OR existing_app_role = '' THEN
    IF (new.raw_user_meta_data ->> 'role') IN ('admin', 'super_admin') THEN
      existing_app_role := 'customer'; -- Reject unauthorized privilege escalation
    ELSE
      existing_app_role := COALESCE(new.raw_user_meta_data ->> 'role', 'customer');
    END IF;
    new.raw_app_meta_data := jsonb_set(
      COALESCE(new.raw_app_meta_data, '{}'::jsonb),
      '{role}',
      to_jsonb(existing_app_role)
    );
  END IF;

  RETURN new;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_after_user_signup()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  user_role TEXT;
  v_first_name TEXT;
  v_last_name TEXT;
  v_phone TEXT;
  v_buyer_type TEXT;
BEGIN
  -- SECURITY FIX: ONLY trust server-controlled raw_app_meta_data
  user_role := COALESCE(new.raw_app_meta_data ->> 'role', 'customer');
  v_first_name := new.raw_user_meta_data ->> 'first_name';
  v_last_name := new.raw_user_meta_data ->> 'last_name';
  v_phone := new.raw_user_meta_data ->> 'phone';
  v_buyer_type := COALESCE(new.raw_user_meta_data ->> 'buyer_type', 'Retail Buyer');

  -- Sanitize phone
  IF v_phone IS NOT NULL AND v_phone <> '' THEN
    IF v_phone !~ '^\+[1-9][0-9]{6,14}$' THEN
      IF ('+' || v_phone) ~ '^\+[1-9][0-9]{6,14}$' THEN
        v_phone := '+' || v_phone;
      ELSE
        v_phone := NULL;
      END IF;
    END IF;
  END IF;

  -- Insert into public.users
  INSERT INTO public.users (id, email, role, first_name, last_name, phone, buyer_type, created_at, updated_at)
  VALUES (
    new.id,
    new.email,
    user_role,
    v_first_name,
    v_last_name,
    v_phone,
    v_buyer_type,
    new.created_at,
    new.created_at
  )
  ON CONFLICT (id) DO UPDATE
  SET email = EXCLUDED.email,
      role = EXCLUDED.role,
      first_name = COALESCE(EXCLUDED.first_name, public.users.first_name),
      last_name = COALESCE(EXCLUDED.last_name, public.users.last_name),
      phone = COALESCE(EXCLUDED.phone, public.users.phone),
      buyer_type = COALESCE(EXCLUDED.buyer_type, public.users.buyer_type),
      updated_at = now();

  -- If the role is admin or super_admin, also sync to public.admins
  IF user_role IN ('admin', 'super_admin') THEN
    INSERT INTO public.admins (id, email, role, created_at)
    VALUES (
      new.id,
      new.email,
      user_role,
      new.created_at
    )
    ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        role = EXCLUDED.role;
  END IF;

  RETURN new;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_after_user_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  old_role TEXT;
  new_role TEXT;
  v_first_name TEXT;
  v_last_name TEXT;
  v_phone TEXT;
  v_buyer_type TEXT;
BEGIN
  old_role := COALESCE(old.raw_app_meta_data ->> 'role', 'customer');
  new_role := COALESCE(new.raw_app_meta_data ->> 'role', 'customer');
  v_first_name := new.raw_user_meta_data ->> 'first_name';
  v_last_name := new.raw_user_meta_data ->> 'last_name';
  v_phone := new.raw_user_meta_data ->> 'phone';
  v_buyer_type := new.raw_user_meta_data ->> 'buyer_type';

  IF v_phone IS NOT NULL AND v_phone <> '' THEN
    IF v_phone !~ '^\+[1-9][0-9]{6,14}$' THEN
      IF ('+' || v_phone) ~ '^\+[1-9][0-9]{6,14}$' THEN
        v_phone := '+' || v_phone;
      ELSE
        v_phone := NULL;
      END IF;
    END IF;
  END IF;

  UPDATE public.users
  SET email = new.email,
      role = new_role,
      first_name = COALESCE(v_first_name, public.users.first_name),
      last_name = COALESCE(v_last_name, public.users.last_name),
      phone = CASE 
        WHEN v_phone IS NOT NULL AND v_phone <> '' THEN v_phone 
        ELSE public.users.phone 
      END,
      buyer_type = COALESCE(v_buyer_type, public.users.buyer_type),
      updated_at = now()
  WHERE id = new.id;

  IF new_role IN ('admin', 'super_admin') THEN
    INSERT INTO public.admins (id, email, role, created_at)
    VALUES (new.id, new.email, new_role, new.created_at)
    ON CONFLICT (id) DO UPDATE
    SET email = EXCLUDED.email,
        role = EXCLUDED.role;
  ELSE
    DELETE FROM public.admins WHERE id = new.id;
  END IF;

  RETURN new;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_auth_audit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.audit_logs (user_id, action, entity, entity_id, details) 
    VALUES (NEW.id, 'signup', 'auth', NEW.id, jsonb_build_object('email', NEW.email));
  ELSIF TG_OP = 'UPDATE' AND OLD.last_sign_in_at IS DISTINCT FROM NEW.last_sign_in_at THEN
    INSERT INTO public.audit_logs (user_id, action, entity, entity_id, details) 
    VALUES (NEW.id, 'login', 'auth', NEW.id, jsonb_build_object('email', NEW.email));
  END IF;
  RETURN NEW;
END;
$$;

-- Revoke public PostgREST execution on internal trigger functions
REVOKE EXECUTE ON FUNCTION public.handle_before_user_signup() FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.handle_after_user_signup() FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.handle_after_user_update() FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.handle_auth_audit() FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.handle_new_user() FROM public, anon, authenticated;

-- ============================================================================
-- 7. CLEAN UP ORPHANED ADMIN ROWS
-- ============================================================================
-- Remove any records from public.admins where the UUID does not exist in auth.users
DELETE FROM public.admins
WHERE id NOT IN (SELECT id FROM auth.users);
