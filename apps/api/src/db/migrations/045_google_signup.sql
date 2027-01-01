-- Migration: new accounts come from Google and finish a first-time step. Run by hand in the
-- Supabase SQL editor, after 044. Safe to run again.
--
-- 1. users.onboarded_at: NULL until a new Google user has chosen an account type and given a phone
--    number. Every account that exists now counts as finished.
-- 2. complete_onboarding: the only way to choose the account type, once, and the only place a venue
--    is created. Browsers can no longer insert venues.
-- 3. One venue per owner.
-- 4. hook_google_signups_only: refuses any other kind of sign-up. It does nothing until it is chosen
--    in the dashboard: Authentication > Hooks > Before User Created. Existing password logins and
--    accounts made with the secret key are not affected.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'onboarded_at'
  ) THEN
    ALTER TABLE users ADD COLUMN onboarded_at timestamptz;
    UPDATE users SET onboarded_at = created_at;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_google boolean := COALESCE(NEW.raw_app_meta_data->>'provider', '') = 'google';
  v_name text := btrim(COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', ''));
BEGIN
  -- users.name needs two characters, and a name that breaks the rule would fail the whole sign-up.
  IF char_length(v_name) < 2 THEN
    v_name := split_part(NEW.email, '@', 1);
  END IF;
  IF char_length(v_name) < 2 THEN
    v_name := 'New user';
  END IF;

  INSERT INTO public.users (id, name, email, password_hash, role, city, onboarded_at)
  VALUES (
    NEW.id,
    v_name,
    NEW.email,
    'supabase_managed',
    CASE
      WHEN NOT v_google AND NEW.raw_user_meta_data->>'role' = 'venue_producer' THEN 'venue_producer'::user_role
      ELSE 'comedian'::user_role
    END,
    COALESCE(NEW.raw_user_meta_data->>'city', 'Delhi'),
    CASE WHEN v_google THEN NULL ELSE now() END
  );
  RETURN NEW;
END;
$function$;

-- Fails if an owner already has two venues; remove the extra one first.
CREATE UNIQUE INDEX IF NOT EXISTS venues_one_per_owner ON venues (owner_id) WHERE owner_id IS NOT NULL;

CREATE OR REPLACE FUNCTION complete_onboarding(
  p_user_id uuid,
  p_role text,
  p_name text,
  p_phone text,
  p_venue_name text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  u users%ROWTYPE;
  v_name text := btrim(COALESCE(p_name, ''));
  v_venue text := btrim(COALESCE(p_venue_name, ''));
BEGIN
  SELECT * INTO u FROM users WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF u.onboarded_at IS NOT NULL OR u.role::text = 'admin' THEN
    RETURN jsonb_build_object('success', false, 'code', 'already_done');
  END IF;
  IF p_role IS NULL OR p_role NOT IN ('comedian', 'venue_producer') THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_role');
  END IF;
  IF char_length(v_name) NOT BETWEEN 2 AND 100 THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_name');
  END IF;
  IF p_phone IS NULL OR p_phone !~ '^\+?[0-9]{10,15}$' THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_phone');
  END IF;
  IF p_role = 'venue_producer' AND char_length(v_venue) NOT BETWEEN 2 AND 100 THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_venue_name');
  END IF;

  UPDATE users
     SET role = p_role::user_role, name = v_name, phone = p_phone, onboarded_at = now()
   WHERE id = p_user_id;

  -- Everything else about a venue starts at its default: pending, unverified, no photos.
  IF p_role = 'venue_producer' THEN
    INSERT INTO venues (owner_id, name, address, city, state, country, description)
    VALUES (p_user_id, v_venue, 'To be updated', 'Delhi', 'Delhi', 'India', '');
  END IF;

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION complete_onboarding(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION complete_onboarding(uuid, text, text, text, text) TO service_role;

DROP POLICY IF EXISTS "venues_insert_own" ON venues;
DROP POLICY IF EXISTS "venues_insert_authenticated" ON venues;
REVOKE INSERT ON TABLE venues FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION hook_google_signups_only(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF event->'user'->'app_metadata'->>'provider' = 'google' THEN
    RETURN '{}'::jsonb;
  END IF;
  RETURN jsonb_build_object('error', jsonb_build_object(
    'http_code', 403,
    'message', 'New accounts are created with Google. Use Continue with Google.'
  ));
END;
$$;

REVOKE ALL ON FUNCTION hook_google_signups_only(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION hook_google_signups_only(jsonb) TO supabase_auth_admin;
GRANT USAGE ON SCHEMA public TO supabase_auth_admin;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_table_privilege(r, 'venues', 'INSERT')
       OR has_any_column_privilege(r, 'venues', 'INSERT')
       OR has_column_privilege(r, 'users', 'onboarded_at', 'UPDATE')
       OR has_function_privilege(r, 'complete_onboarding(uuid, text, text, text, text)', 'EXECUTE')
       OR has_function_privilege(r, 'hook_google_signups_only(jsonb)', 'EXECUTE') THEN
      RAISE EXCEPTION '045: % has more access than intended', r;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', 'complete_onboarding(uuid, text, text, text, text)', 'EXECUTE')
     OR NOT has_function_privilege('supabase_auth_admin', 'hook_google_signups_only(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION '045: a needed privilege is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM users WHERE onboarded_at IS NULL AND role::text = 'admin') THEN
    RAISE EXCEPTION '045: an admin would be asked to finish sign-up';
  END IF;
END;
$$;

COMMIT;
