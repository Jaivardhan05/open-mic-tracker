-- Migration: close the remaining direct browser writes. Run by hand in the
-- Supabase SQL editor, after 041. Safe to run again.
--
-- "spots_owner_all" and "venue_shows_owner_all" let a signed-in owner write
-- those tables straight through PostgREST, past the API's checks, and the spots
-- rule never looked at whose show a spot was attached to. "bookings_insert_own"
-- did the same for the old bookings. anon also held write grants on five tables
-- that only row level security was stopping.
--
-- After this, clients only read these tables. Writes go through the API (service
-- role) or a SECURITY DEFINER function. Two client writes stay, both used by
-- signup and the profile page: a user's own name, phone and city, and the venue
-- row created at signup (closed later, when signup moves to the API).
--
-- The internal review, hide and suspend columns of venues also stop being
-- readable with the public key or a login; the API serves them where needed.
-- owner_id stays readable: the public policies on spots and venue_shows use it.

BEGIN;

-- spots, venue_shows: read only. Owners keep reading their own rows, which the
-- "read requests for own spots" policy relies on.
DROP POLICY IF EXISTS "spots_owner_all" ON spots;
DROP POLICY IF EXISTS "spots_owner_read_own" ON spots;
CREATE POLICY "spots_owner_read_own"
  ON spots FOR SELECT TO authenticated
  USING (auth.uid() = venue_producer_id);

DROP POLICY IF EXISTS "venue_shows_owner_all" ON venue_shows;
DROP POLICY IF EXISTS "venue_shows_owner_read_own" ON venue_shows;
CREATE POLICY "venue_shows_owner_read_own"
  ON venue_shows FOR SELECT TO authenticated
  USING (auth.uid() = venue_producer_id);

REVOKE ALL ON TABLE spots, venue_shows, shows FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE spots, venue_shows, shows TO anon, authenticated;

-- bookings (old system), venue_notices: own rows, read only, signed in.
DROP POLICY IF EXISTS "bookings_insert_own" ON bookings;
REVOKE ALL ON TABLE bookings, venue_notices FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE bookings, venue_notices TO authenticated;

-- users: the signup trigger creates the row, so no client insert is needed.
DROP POLICY IF EXISTS "users_insert_own" ON users;
REVOKE ALL ON TABLE users FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE users TO authenticated;
GRANT UPDATE (name, phone, city) ON TABLE users TO authenticated;

-- venues: insert stays for signup only.
REVOKE ALL ON TABLE venues FROM PUBLIC, anon, authenticated;
GRANT INSERT ON TABLE venues TO authenticated;

DO $$
DECLARE
  hidden text[] := ARRAY['review_reason', 'reviewed_at', 'reviewed_by', 'submitted_at',
                         'hidden_reason', 'hidden_at', 'hidden_by',
                         'suspension_reason', 'suspended_at', 'suspended_by'];
  contact text[] := ARRAY['contact_email', 'contact_phone'];
  for_anon text;
  for_member text;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ') FILTER (WHERE column_name <> ALL (contact)),
         string_agg(quote_ident(column_name), ', ')
    INTO for_anon, for_member
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'venues' AND column_name <> ALL (hidden);

  EXECUTE format('GRANT SELECT (%s) ON TABLE venues TO anon', for_anon);
  EXECUTE format('GRANT SELECT (%s) ON TABLE venues TO authenticated', for_member);
END;
$$;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE spots, venue_shows, shows, bookings, venue_notices, users, venues TO service_role;

-- Abort the whole migration if the result is not exactly as intended.
DO $$
DECLARE
  r text;
  t text;
  p text;
  c text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH t IN ARRAY ARRAY['spots', 'venue_shows', 'shows', 'bookings', 'venue_notices', 'users', 'venues'] LOOP
      FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, t, p) AND NOT (r = 'authenticated' AND t = 'venues' AND p = 'INSERT') THEN
          RAISE EXCEPTION '042: % still has % on %', r, p, t;
        END IF;
      END LOOP;
    END LOOP;
    FOREACH c IN ARRAY ARRAY['review_reason', 'reviewed_by', 'hidden_reason', 'suspension_reason'] LOOP
      IF has_column_privilege(r, 'venues', c, 'SELECT') THEN
        RAISE EXCEPTION '042: % can still read venues.%', r, c;
      END IF;
    END LOOP;
  END LOOP;

  IF has_column_privilege('anon', 'venues', 'contact_phone', 'SELECT')
     OR has_column_privilege('authenticated', 'users', 'role', 'UPDATE')
     OR has_column_privilege('authenticated', 'users', 'email', 'UPDATE')
     OR has_table_privilege('anon', 'users', 'SELECT') THEN
    RAISE EXCEPTION '042: a client has more access than intended';
  END IF;

  IF NOT (has_table_privilege('anon', 'spots', 'SELECT')
          AND has_column_privilege('anon', 'venues', 'owner_id', 'SELECT')
          AND has_column_privilege('authenticated', 'venues', 'contact_phone', 'SELECT')
          AND has_table_privilege('authenticated', 'venues', 'INSERT')
          AND has_column_privilege('authenticated', 'users', 'phone', 'UPDATE')
          AND has_table_privilege('service_role', 'spots', 'INSERT')
          AND has_table_privilege('service_role', 'venues', 'UPDATE')) THEN
    RAISE EXCEPTION '042: a needed privilege was lost';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('spots', 'venue_shows', 'shows', 'bookings', 'venue_notices')
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION '042: a write policy still exists';
  END IF;
END;
$$;

COMMIT;

-- Check afterwards (expect: false, false, false, false, true, true):
--   select
--     has_table_privilege('authenticated', 'spots', 'INSERT') as client_spots,
--     has_table_privilege('authenticated', 'venue_shows', 'UPDATE') as client_shows,
--     has_table_privilege('authenticated', 'bookings', 'INSERT') as client_bookings,
--     has_column_privilege('authenticated', 'venues', 'review_reason', 'SELECT') as client_notes,
--     has_column_privilege('authenticated', 'users', 'phone', 'UPDATE') as client_profile,
--     has_table_privilege('service_role', 'spots', 'INSERT') as api_spots;
