-- Migration: close the direct-write path on venues. Run by hand in the Supabase
-- SQL editor, after 037. Safe to run again.
--
-- The policy "venues_owner_update_own" lets a signed-in owner update their own
-- row straight through PostgREST. The moderation trigger (018) protects only the
-- moderation columns, so name, city, description, photos and the rest could be
-- written without any of the API's checks.
--
-- UPDATE, DELETE and TRUNCATE are taken away from anon and authenticated. Every
-- update goes through the API (service role) or a SECURITY DEFINER function.
-- INSERT stays, because signup creates the venue row from the browser, but such
-- a row may not carry photos. SELECT is unchanged.

BEGIN;

DROP POLICY IF EXISTS "venues_owner_update_own" ON venues;

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE venues FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION venues_client_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_role text;
BEGIN
  v_role := COALESCE(
    NULLIF(current_setting('request.jwt.claims', true), '')::json ->> 'role',
    current_setting('request.jwt.claim.role', true),
    ''
  );

  IF v_role IN ('anon', 'authenticated') AND cardinality(NEW.photos) > 0 THEN
    RAISE EXCEPTION 'photos cannot be set when a venue is created' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION venues_client_insert_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION venues_client_insert_guard() TO service_role;

DROP TRIGGER IF EXISTS venues_3_client_insert_guard ON venues;
CREATE TRIGGER venues_3_client_insert_guard
  BEFORE INSERT ON venues
  FOR EACH ROW EXECUTE FUNCTION venues_client_insert_guard();

-- Abort the whole migration if the result is not exactly as intended.
DO $$
DECLARE
  r text;
  p text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH p IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE'] LOOP
      IF has_table_privilege(r, 'venues', p) THEN
        RAISE EXCEPTION '038: % still has % on venues', r, p;
      END IF;
    END LOOP;
    IF has_any_column_privilege(r, 'venues', 'UPDATE') THEN
      RAISE EXCEPTION '038: % can still update a venues column', r;
    END IF;
  END LOOP;

  IF NOT (has_table_privilege('authenticated', 'venues', 'SELECT')
          AND has_table_privilege('authenticated', 'venues', 'INSERT')) THEN
    RAISE EXCEPTION '038: authenticated lost SELECT or INSERT on venues';
  END IF;

  IF NOT (has_table_privilege('service_role', 'venues', 'SELECT')
          AND has_table_privilege('service_role', 'venues', 'INSERT')
          AND has_table_privilege('service_role', 'venues', 'UPDATE')
          AND has_table_privilege('service_role', 'venues', 'DELETE')) THEN
    RAISE EXCEPTION '038: service_role lost privileges on venues';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'venues' AND cmd IN ('UPDATE', 'DELETE', 'ALL')
  ) THEN
    RAISE EXCEPTION '038: a write policy still exists on venues';
  END IF;
END;
$$;

COMMIT;

-- Check afterwards (expect: false, true, true, 1):
--   select
--     has_table_privilege('authenticated', 'venues', 'UPDATE') as client_update,
--     has_table_privilege('authenticated', 'venues', 'INSERT') as client_insert,
--     has_table_privilege('service_role', 'venues', 'UPDATE') as api_update,
--     (select count(*) from pg_trigger where tgname = 'venues_3_client_insert_guard') as guard;
