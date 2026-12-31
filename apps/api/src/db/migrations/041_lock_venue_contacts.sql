-- Migration: a venue's contact email and phone are for signed-in accounts only.
-- Run by hand in the Supabase SQL editor, after 040. Safe to run again.
--
-- The public key is in the web app, so anyone could read these two columns
-- straight through PostgREST. anon keeps every other column. authenticated and
-- service_role are unchanged.
--
-- A column added to venues later is NOT readable by anon until it is granted.

BEGIN;

GRANT SELECT ON TABLE venues TO authenticated, service_role;
REVOKE SELECT ON TABLE venues FROM PUBLIC, anon;

DO $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ') INTO cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'venues'
    AND column_name NOT IN ('contact_email', 'contact_phone');

  EXECUTE format('GRANT SELECT (%s) ON TABLE venues TO anon', cols);

  IF has_column_privilege('anon', 'venues', 'contact_email', 'SELECT')
     OR has_column_privilege('anon', 'venues', 'contact_phone', 'SELECT') THEN
    RAISE EXCEPTION '041: anon can still read a contact column';
  END IF;
  IF NOT (has_column_privilege('anon', 'venues', 'name', 'SELECT')
          AND has_column_privilege('authenticated', 'venues', 'contact_phone', 'SELECT')) THEN
    RAISE EXCEPTION '041: a needed privilege was lost';
  END IF;
END;
$$;

COMMIT;

-- Check afterwards (expect: false, false, true, true):
--   select
--     has_column_privilege('anon', 'venues', 'contact_phone', 'SELECT') as anon_phone,
--     has_column_privilege('anon', 'venues', 'contact_email', 'SELECT') as anon_email,
--     has_column_privilege('anon', 'venues', 'name', 'SELECT') as anon_name,
--     has_column_privilege('authenticated', 'venues', 'contact_phone', 'SELECT') as member_phone;
