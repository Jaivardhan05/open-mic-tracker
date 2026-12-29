-- 039: reserved comedians.
-- Run by hand in the Supabase SQL editor, after 038. Safe to run again.
--
-- Busking spots are open to every comedian. Non-busking and hosting spots of a
-- show are open to everyone when that show allows all, otherwise only to the
-- comedians on that show's list. A new show copies the venue's current setting
-- and list. Shows created before this migration have no row and stay open.
--
-- Additive: four tables, new functions, two triggers on new paths, and
-- apply_to_spot and accept_spot_request (036) copied with one block each.
-- It also closes the legacy path: non-busking legacy bookings and direct writes
-- to the legacy shows table.
--
-- Writes with no request JWT claims (the SQL editor) are exempt, as in 020.
--
-- Result codes: not_found, bad_value, no_match, not_approved, not_reserved.

BEGIN;

-- ---------------------------------------------------------------------------
-- Tables (service_role only)
-- ---------------------------------------------------------------------------

-- The venue's current setting and list: what the next show will copy.
CREATE TABLE IF NOT EXISTS venue_access (
  venue_id uuid PRIMARY KEY REFERENCES venues(id) ON DELETE CASCADE,
  allow_all boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS venue_reserved_comedians (
  venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
  comedian_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (venue_id, comedian_id)
);

-- One show's own setting and list. No row = open to all.
CREATE TABLE IF NOT EXISTS show_access (
  show_id uuid PRIMARY KEY REFERENCES venue_shows(id) ON DELETE CASCADE,
  allow_all boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS show_reserved_comedians (
  show_id uuid NOT NULL REFERENCES show_access(show_id) ON DELETE CASCADE,
  comedian_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (show_id, comedian_id)
);

ALTER TABLE venue_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE venue_reserved_comedians ENABLE ROW LEVEL SECURITY;
ALTER TABLE show_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE show_reserved_comedians ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON venue_access, venue_reserved_comedians, show_access, show_reserved_comedians
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON venue_access, venue_reserved_comedians, show_access, show_reserved_comedians
  TO service_role;

-- ---------------------------------------------------------------------------
-- The one definition of "may apply"
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION reserved_int_can_apply(p_spot_id uuid, p_comedian_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE((
    SELECT sp.spot_type = 'busking'
        OR a.show_id IS NULL
        OR a.allow_all
        OR EXISTS (SELECT 1 FROM show_reserved_comedians c
                    WHERE c.show_id = a.show_id AND c.comedian_id = p_comedian_id)
      FROM spots sp
      LEFT JOIN show_access a ON a.show_id = sp.show_id
     WHERE sp.id = p_spot_id), false);
$$;

-- ---------------------------------------------------------------------------
-- A new show copies the venue's setting and list, whatever created it
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION venue_shows_copy_access()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_venue uuid;
BEGIN
  SELECT id INTO v_venue FROM venues WHERE owner_id = NEW.venue_producer_id ORDER BY id LIMIT 1;

  INSERT INTO show_access (show_id, allow_all)
  VALUES (NEW.id, COALESCE((SELECT allow_all FROM venue_access WHERE venue_id = v_venue), true));

  INSERT INTO show_reserved_comedians (show_id, comedian_id)
  SELECT NEW.id, comedian_id FROM venue_reserved_comedians WHERE venue_id = v_venue;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_venue_shows_copy_access ON venue_shows;
CREATE TRIGGER trg_venue_shows_copy_access
  AFTER INSERT ON venue_shows
  FOR EACH ROW EXECUTE FUNCTION venue_shows_copy_access();

-- ---------------------------------------------------------------------------
-- Backstop trigger: every write path, whatever function is used
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION spot_requests_reserved_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF COALESCE(current_setting('request.jwt.claims', true), '') = '' THEN
    RETURN NEW;
  END IF;
  -- On update: only becoming accepted, or being moved to another spot or person.
  IF TG_OP = 'UPDATE' THEN
    IF NOT (NEW.status = 'accepted' AND OLD.status IS DISTINCT FROM 'accepted')
       AND (NEW.spot_id, NEW.comedian_id) IS NOT DISTINCT FROM (OLD.spot_id, OLD.comedian_id) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NOT reserved_int_can_apply(NEW.spot_id, NEW.comedian_id) THEN
    RAISE EXCEPTION 'You cannot apply for these yet' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_spot_requests_reserved_gate ON spot_requests;
CREATE TRIGGER trg_spot_requests_reserved_gate
  BEFORE INSERT OR UPDATE ON spot_requests
  FOR EACH ROW EXECUTE FUNCTION spot_requests_reserved_gate();

-- ---------------------------------------------------------------------------
-- Matching and list helpers
-- ---------------------------------------------------------------------------

-- The exact typed address, ignoring case and outer spaces. Active comedians only.
CREATE OR REPLACE FUNCTION reserved_int_match(p_email text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT id FROM users
   WHERE lower(email) = lower(btrim(p_email)) AND role = 'comedian' AND is_active
   ORDER BY id LIMIT 1;
$$;

CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email));

CREATE OR REPLACE FUNCTION reserved_int_people(p_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'comedian_id', u.id, 'name', u.name, 'email', u.email, 'instagram_url', u.instagram_url,
           'x_url', u.x_url, 'youtube_url', u.youtube_url, 'contact_email', u.contact_email)
           ORDER BY u.name, u.id), '[]'::jsonb)
    FROM users u WHERE u.id = ANY (p_ids);
$$;

-- The new list: kept ids (which must already be allowed) plus typed addresses.
-- A bare id can never add someone, so ids cannot be used to read accounts.
CREATE OR REPLACE FUNCTION reserved_int_build(
  p_owner_id uuid, p_current uuid[], p_keep uuid[], p_add text[]
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ids uuid[] := COALESCE(p_keep, '{}');
  v_email text;
  v_id uuid;
BEGIN
  IF cardinality(v_ids) > 1000 OR cardinality(COALESCE(p_add, '{}')) > 100
     OR NOT v_ids <@ COALESCE(p_current, '{}') THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_value');
  END IF;
  -- Adding tells the caller whether an address has an account, like searching.
  IF cardinality(COALESCE(p_add, '{}')) > 0 AND NOT venue_can_operate(p_owner_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_approved');
  END IF;
  FOREACH v_email IN ARRAY COALESCE(p_add, '{}') LOOP
    v_id := reserved_int_match(v_email);
    IF v_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'code', 'no_match', 'email', v_email);
    END IF;
    v_ids := v_ids || v_id;
  END LOOP;
  RETURN jsonb_build_object('success', true,
    'ids', (SELECT COALESCE(jsonb_agg(DISTINCT x), '[]'::jsonb) FROM unnest(v_ids) x));
END;
$$;

-- One notice per comedian, venue and day, however many lists they joined.
CREATE OR REPLACE FUNCTION reserved_int_notify(p_venue_id uuid, p_ids uuid[])
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO notifications (user_id, kind, title, body, link, dedupe_key)
  SELECT i, 'reserved_added', 'You can apply for reserved spots at ' || v.name,
         'You were added to a list for non-busking and hosting spots.',
         '/venues/' || v.id::text,
         'reserved:' || v.id::text || ':' || to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')
    FROM unnest(p_ids) i JOIN venues v ON v.id = p_venue_id
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;
$$;

-- Writes a venue's setting and list. NULL allow_all or ids = leave as it is.
CREATE OR REPLACE FUNCTION reserved_int_write_venue(p_venue_id uuid, p_allow_all boolean, p_ids uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new uuid[];
BEGIN
  INSERT INTO venue_access (venue_id, allow_all) VALUES (p_venue_id, COALESCE(p_allow_all, true))
  ON CONFLICT (venue_id) DO UPDATE
     SET allow_all = COALESCE(p_allow_all, venue_access.allow_all), updated_at = now();
  IF p_ids IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM venue_reserved_comedians WHERE venue_id = p_venue_id AND NOT comedian_id = ANY (p_ids);
  WITH added AS (
    INSERT INTO venue_reserved_comedians (venue_id, comedian_id)
    SELECT p_venue_id, i FROM unnest(p_ids) i
    ON CONFLICT DO NOTHING RETURNING comedian_id
  )
  SELECT array_agg(comedian_id) INTO v_new FROM added;
  PERFORM reserved_int_notify(p_venue_id, v_new);
END;
$$;

-- ---------------------------------------------------------------------------
-- Owner functions. The API passes the signed-in user as the actor.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION reserved_search(p_venue_id uuid, p_actor_id uuid, p_email text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF NOT venue_can_operate(p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_approved');
  END IF;
  v_id := reserved_int_match(p_email);
  RETURN jsonb_build_object('success', true, 'match', reserved_int_people(ARRAY[v_id]) -> 0);
END;
$$;

CREATE OR REPLACE FUNCTION reserved_get_venue(p_venue_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  RETURN jsonb_build_object('success', true,
    'allow_all', COALESCE((SELECT allow_all FROM venue_access WHERE venue_id = p_venue_id), true),
    'people', reserved_int_people(ARRAY(SELECT comedian_id FROM venue_reserved_comedians WHERE venue_id = p_venue_id)));
END;
$$;

CREATE OR REPLACE FUNCTION reserved_get_show(p_show_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM venue_shows WHERE id = p_show_id AND venue_producer_id = p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  RETURN jsonb_build_object('success', true,
    'allow_all', COALESCE((SELECT allow_all FROM show_access WHERE show_id = p_show_id), true),
    'people', reserved_int_people(ARRAY(SELECT comedian_id FROM show_reserved_comedians WHERE show_id = p_show_id)));
END;
$$;

-- The venue's list, for shows published from now on.
CREATE OR REPLACE FUNCTION reserved_save_venue(
  p_venue_id uuid, p_actor_id uuid, p_allow_all boolean, p_keep uuid[], p_add text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_built jsonb;
  v_ids uuid[];
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('reserved:' || p_venue_id::text, 0));
  IF p_keep IS NOT NULL OR p_add IS NOT NULL THEN
    v_built := reserved_int_build(p_actor_id,
      ARRAY(SELECT comedian_id FROM venue_reserved_comedians WHERE venue_id = p_venue_id), p_keep, p_add);
    IF NOT (v_built ->> 'success')::boolean THEN
      RETURN v_built;
    END IF;
    v_ids := ARRAY(SELECT jsonb_array_elements_text(v_built -> 'ids')::uuid);
  END IF;
  PERFORM reserved_int_write_venue(p_venue_id, p_allow_all, v_ids);
  RETURN jsonb_build_object('success', true);
END;
$$;

-- One show only. The venue's list is not touched.
CREATE OR REPLACE FUNCTION reserved_save_show(
  p_show_id uuid, p_actor_id uuid, p_allow_all boolean, p_keep uuid[], p_add text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_venue uuid;
  v_built jsonb;
  v_ids uuid[];
  v_new uuid[];
BEGIN
  PERFORM 1 FROM venue_shows WHERE id = p_show_id AND venue_producer_id = p_actor_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  SELECT id INTO v_venue FROM venues WHERE owner_id = p_actor_id ORDER BY id LIMIT 1;

  IF p_keep IS NOT NULL OR p_add IS NOT NULL THEN
    -- May keep anyone on this show's list or the venue's.
    v_built := reserved_int_build(p_actor_id,
      ARRAY(SELECT comedian_id FROM show_reserved_comedians WHERE show_id = p_show_id
            UNION SELECT comedian_id FROM venue_reserved_comedians WHERE venue_id = v_venue), p_keep, p_add);
    IF NOT (v_built ->> 'success')::boolean THEN
      RETURN v_built;
    END IF;
    v_ids := ARRAY(SELECT jsonb_array_elements_text(v_built -> 'ids')::uuid);
  END IF;

  INSERT INTO show_access (show_id, allow_all) VALUES (p_show_id, COALESCE(p_allow_all, true))
  ON CONFLICT (show_id) DO UPDATE
     SET allow_all = COALESCE(p_allow_all, show_access.allow_all), updated_at = now();

  IF v_ids IS NOT NULL THEN
    DELETE FROM show_reserved_comedians WHERE show_id = p_show_id AND NOT comedian_id = ANY (v_ids);
    WITH added AS (
      INSERT INTO show_reserved_comedians (show_id, comedian_id)
      SELECT p_show_id, i FROM unnest(v_ids) i
      ON CONFLICT DO NOTHING RETURNING comedian_id
    )
    SELECT array_agg(comedian_id) INTO v_new FROM added;
    PERFORM reserved_int_notify(v_venue, v_new);
  END IF;
  RETURN jsonb_build_object('success', true);
END;
$$;

-- Saves the venue's setting and list and publishes the show, or neither.
CREATE OR REPLACE FUNCTION create_show_reserved(
  p_venue_producer_id uuid, p_date date, p_start_time time, p_end_time time, p_busking_spots integer, p_busking_price numeric,
  p_non_busking_spots integer, p_non_busking_price numeric, p_hosting boolean, p_hosting_price numeric,
  p_allow_all boolean, p_keep uuid[], p_add text[]
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_venue uuid;
  v_built jsonb;
  v_ids uuid[];
  v_result json;
BEGIN
  SELECT id INTO v_venue FROM venues WHERE owner_id = p_venue_producer_id ORDER BY id LIMIT 1;
  IF v_venue IS NULL THEN
    RETURN json_build_object('success', false, 'code', 'not_found', 'error', 'Venue not found');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('reserved:' || v_venue::text, 0));

  IF p_keep IS NOT NULL OR p_add IS NOT NULL THEN
    v_built := reserved_int_build(p_venue_producer_id,
      ARRAY(SELECT comedian_id FROM venue_reserved_comedians WHERE venue_id = v_venue), p_keep, p_add);
    IF NOT (v_built ->> 'success')::boolean THEN
      RETURN v_built::json;
    END IF;
    v_ids := ARRAY(SELECT jsonb_array_elements_text(v_built -> 'ids')::uuid);
  END IF;

  BEGIN
    PERFORM reserved_int_write_venue(v_venue, p_allow_all, v_ids);
    v_result := create_show(p_venue_producer_id, p_date, p_start_time, p_end_time, p_busking_spots,
      p_busking_price, p_non_busking_spots, p_non_busking_price, p_hosting, p_hosting_price);
    IF NOT (v_result ->> 'success')::boolean THEN
      RAISE EXCEPTION USING ERRCODE = 'RSV01';  -- undo the list change
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'RSV01' THEN
      NULL;
  END;
  RETURN v_result;
END;
$$;

-- The spots at a venue this comedian cannot apply for. Never reveals a list.
CREATE OR REPLACE FUNCTION reserved_blocked_spots(p_venue_id uuid, p_comedian_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(jsonb_agg(sp.id), '[]'::jsonb)
    FROM venues v
    JOIN spots sp ON sp.venue_producer_id = v.owner_id
   WHERE v.id = p_venue_id AND NOT sp.is_cancelled
     AND sp.date >= (now() AT TIME ZONE 'Asia/Kolkata')::date - 1
     AND NOT reserved_int_can_apply(sp.id, p_comedian_id);
$$;

-- ---------------------------------------------------------------------------
-- Legacy shows: no reserved list there, so non-busking is closed
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION bookings_busking_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF COALESCE(current_setting('request.jwt.claims', true), '') = '' THEN
    RETURN NEW;
  END IF;
  IF (SELECT spot_type FROM shows WHERE id = NEW.show_id) IS DISTINCT FROM 'busking' THEN
    RAISE EXCEPTION 'This booking type is closed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bookings_busking_only ON bookings;
CREATE TRIGGER trg_bookings_busking_only
  BEFORE INSERT ON bookings
  FOR EACH ROW EXECUTE FUNCTION bookings_busking_only();

DROP POLICY IF EXISTS "shows_owner_all" ON shows;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE shows FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Replaced: copies of the 036 functions with one block each
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION apply_to_spot(
  p_spot_id uuid,
  p_comedian_id uuid
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_spot spots%ROWTYPE;
  v_request spot_requests%ROWTYPE;
  v_dues jsonb;
BEGIN
  SELECT * INTO v_spot
  FROM spots
  WHERE id = p_spot_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('success', false, 'error', 'Spot not found');
  END IF;

  IF v_spot.is_cancelled THEN
    RETURN json_build_object('success', false, 'error', 'Spot is cancelled');
  END IF;

  IF v_spot.date < CURRENT_DATE THEN
    RETURN json_build_object('success', false, 'error', 'Spot has already passed');
  END IF;

  IF EXISTS (
    SELECT 1 FROM spot_requests
    WHERE spot_id = p_spot_id
    AND comedian_id = p_comedian_id
    AND status IN ('pending', 'accepted', 'waitlisted')
  ) THEN
    RETURN json_build_object('success', false, 'error', 'You already have an active request for this spot');
  END IF;

  -- 036: the dues block.
  v_dues := billing_int_dues_for_owner(v_spot.venue_producer_id, p_comedian_id);
  IF v_dues IS NOT NULL THEN
    RETURN (v_dues || jsonb_build_object('success', false, 'code', 'dues_blocked', 'error',
      CASE WHEN (v_dues ->> 'linked_only')::boolean
           THEN 'You cannot request a spot here: there are overdue dues linked to your email address at this venue.'
           ELSE 'You have an overdue bill at this venue. Open Payments to settle it, then request the spot.' END))::json;
  END IF;

  -- 039: reserved comedians.
  IF NOT reserved_int_can_apply(p_spot_id, p_comedian_id) THEN
    RETURN json_build_object('success', false, 'code', 'not_reserved', 'error', 'You cannot apply for these yet');
  END IF;

  INSERT INTO spot_requests (spot_id, comedian_id, status)
  VALUES (p_spot_id, p_comedian_id, 'pending')
  RETURNING * INTO v_request;

  RETURN json_build_object(
    'success', true,
    'request_id', v_request.id,
    'status', v_request.status
  );

EXCEPTION
  WHEN OTHERS THEN
    RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

-- From 036.
CREATE OR REPLACE FUNCTION accept_spot_request(
  p_request_id uuid,
  p_venue_producer_id uuid,
  p_message text DEFAULT NULL,
  p_swap_from_request_id uuid DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_show_id uuid;
  v_comedian_id uuid;
  v_target_spot_id uuid;
  v_request spot_requests%ROWTYPE;
  v_spot spots%ROWTYPE;
  v_old_request spot_requests%ROWTYPE;
  v_old_spot spots%ROWTYPE;
  v_sibling_count integer;
  v_old_label text;
  v_swapped boolean := false;
  v_dues jsonb;
BEGIN
  -- Unlocked read, only to learn which (show, comedian) to serialise on and
  -- to authorise before taking any lock.
  SELECT r.show_id, r.comedian_id, r.spot_id
  INTO v_show_id, v_comedian_id, v_target_spot_id
  FROM spot_requests r
  WHERE r.id = p_request_id;

  IF NOT FOUND THEN
    RETURN json_build_object('success', false, 'code', 'not_found', 'error', 'Request not found');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM spots WHERE id = v_target_spot_id AND venue_producer_id = p_venue_producer_id
  ) THEN
    RETURN json_build_object('success', false, 'code', 'forbidden', 'error', 'Not authorized to act on this spot');
  END IF;

  -- One accept/swap at a time per (show, comedian).
  PERFORM pg_advisory_xact_lock(hashtextextended('accept:' || v_show_id::text || ':' || v_comedian_id::text, 0));

  -- Lock order: target request, sibling accepted request, then spots by id.
  SELECT * INTO v_request FROM spot_requests WHERE id = p_request_id FOR UPDATE;

  SELECT count(*) INTO v_sibling_count
  FROM spot_requests
  WHERE show_id = v_show_id
  AND comedian_id = v_comedian_id
  AND status = 'accepted'
  AND id <> p_request_id;

  IF v_sibling_count > 1 THEN
    RETURN json_build_object(
      'success', false,
      'code', 'duplicate_accepted',
      'error', 'This comedian is already accepted for more than one spot in this show. Resolve that before accepting another.'
    );
  END IF;

  IF v_sibling_count = 1 THEN
    SELECT * INTO v_old_request
    FROM spot_requests
    WHERE show_id = v_show_id
    AND comedian_id = v_comedian_id
    AND status = 'accepted'
    AND id <> p_request_id
    FOR UPDATE;
    -- NOT FOUND here means it was cancelled while we waited for the lock;
    -- v_old_request.id is then NULL and we fall through as "no sibling".
  END IF;

  PERFORM 1
  FROM spots
  WHERE id IN (v_request.spot_id, v_old_request.spot_id)
  ORDER BY id
  FOR UPDATE;

  SELECT * INTO v_spot FROM spots WHERE id = v_request.spot_id;

  IF v_spot.venue_producer_id IS DISTINCT FROM p_venue_producer_id THEN
    RETURN json_build_object('success', false, 'code', 'forbidden', 'error', 'Not authorized to act on this spot');
  END IF;

  IF v_spot.is_cancelled THEN
    RETURN json_build_object('success', false, 'code', 'spot_cancelled', 'error', 'Spot is cancelled');
  END IF;

  IF NOT venue_show_is_upcoming(v_spot.date, v_spot.end_time) THEN
    RETURN json_build_object(
      'success', false,
      'code', 'show_ended',
      'error', 'This show has already ended, so the request can no longer be accepted.'
    );
  END IF;

  IF v_request.status NOT IN ('pending', 'waitlisted') THEN
    RETURN json_build_object('success', false, 'code', 'not_pending', 'error', 'Request is not pending or waitlisted');
  END IF;

  -- 036: the dues block. It covers swaps too; the current spot stays as it is.
  v_dues := billing_int_dues_for_owner(v_spot.venue_producer_id, v_comedian_id);
  IF v_dues IS NOT NULL THEN
    RETURN json_build_object('success', false, 'code', 'dues_blocked', 'comedian_id', v_comedian_id, 'error',
      CASE WHEN (v_dues ->> 'linked_only')::boolean
           THEN 'There are overdue dues linked to this comedian''s email address at your venue. Allow an exception to accept them.'
           ELSE 'This comedian has an overdue bill at your venue. Settle it or allow an exception to accept them.' END);
  END IF;

  -- 039: reserved comedians. Covers accept, waitlist promotion and swap.
  IF NOT reserved_int_can_apply(v_spot.id, v_comedian_id) THEN
    RETURN json_build_object('success', false, 'code', 'not_reserved', 'comedian_id', v_comedian_id, 'error',
      'This comedian is not on the reserved list for this show. Add them to that list to accept them.');
  END IF;

  IF v_old_request.id IS NOT NULL THEN
    SELECT * INTO v_old_spot FROM spots WHERE id = v_old_request.spot_id;
    v_old_label := replace(v_old_spot.spot_type::text, '_', '-');

    IF p_swap_from_request_id IS NULL THEN
      RETURN json_build_object(
        'success', false,
        'code', 'swap_required',
        'error', format('This comedian is already accepted for %s. Confirm the swap to accept this request.', v_old_label)
      );
    END IF;

    IF p_swap_from_request_id IS DISTINCT FROM v_old_request.id THEN
      RETURN json_build_object(
        'success', false,
        'code', 'stale_swap',
        'error', format('This comedian''s situation changed: they are now accepted for %s. Review and try again.', v_old_label)
      );
    END IF;
  ELSIF p_swap_from_request_id IS NOT NULL THEN
    RETURN json_build_object(
      'success', false,
      'code', 'swap_not_needed',
      'error', 'The comedian''s earlier spot was already cancelled. You can accept this request normally.'
    );
  END IF;

  IF v_spot.available_spots <= 0 THEN
    RETURN json_build_object('success', false, 'code', 'no_spots', 'error', 'No spots available');
  END IF;

  IF v_old_request.id IS NOT NULL THEN
    -- Release first so the one-accepted-per-show index is never violated.
    -- Back to the waiting list as pending; requested_at is untouched so the
    -- original queue position is kept. No auto-promotion into the freed slot.
    UPDATE spot_requests
    SET status = 'pending',
        venue_message = NULL,
        decided_at = NULL
    WHERE id = v_old_request.id;

    UPDATE spots
    SET available_spots = LEAST(available_spots + 1, total_spots)
    WHERE id = v_old_request.spot_id;

    v_swapped := true;
  END IF;

  UPDATE spot_requests
  SET status = 'accepted',
      venue_message = p_message,
      decided_at = now()
  WHERE id = p_request_id;

  UPDATE spots
  SET available_spots = available_spots - 1
  WHERE id = v_spot.id
  RETURNING * INTO v_spot;

  IF v_spot.available_spots = 0 THEN
    UPDATE spot_requests
    SET status = 'waitlisted',
        decided_at = now()
    WHERE spot_id = v_spot.id
    AND status = 'pending';
  END IF;

  RETURN json_build_object(
    'success', true,
    'request_id', p_request_id,
    'spot_id', v_spot.id,
    'available_spots', v_spot.available_spots,
    'swapped', v_swapped,
    'released_request_id', v_old_request.id,
    'released_spot_id', v_old_request.spot_id
  );

EXCEPTION
  WHEN unique_violation THEN
    RETURN json_build_object(
      'success', false,
      'code', 'conflict',
      'error', 'This comedian was just accepted for another spot in this show. Refresh and try again.'
    );
  WHEN OTHERS THEN
    RETURN json_build_object('success', false, 'code', 'error', 'error', SQLERRM);
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: service_role only. Abort if anything is off.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  fns regprocedure[] := ARRAY[
    'reserved_int_can_apply(uuid,uuid)',
    'venue_shows_copy_access()',
    'spot_requests_reserved_gate()',
    'reserved_int_match(text)',
    'reserved_int_people(uuid[])',
    'reserved_int_build(uuid,uuid[],uuid[],text[])',
    'reserved_int_notify(uuid,uuid[])',
    'reserved_int_write_venue(uuid,boolean,uuid[])',
    'reserved_search(uuid,uuid,text)',
    'reserved_get_venue(uuid,uuid)',
    'reserved_get_show(uuid,uuid)',
    'reserved_save_venue(uuid,uuid,boolean,uuid[],text[])',
    'reserved_save_show(uuid,uuid,boolean,uuid[],text[])',
    'create_show_reserved(uuid,date,time without time zone,time without time zone,integer,numeric,integer,numeric,boolean,numeric,boolean,uuid[],text[])',
    'reserved_blocked_spots(uuid,uuid)',
    'bookings_busking_only()',
    'apply_to_spot(uuid,uuid)',
    'accept_spot_request(uuid,uuid,text,uuid)'
  ]::regprocedure[];
  f regprocedure;
  t text;
BEGIN
  FOREACH f IN ARRAY fns LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION '039: % has the wrong privileges', f;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY ARRAY['venue_access', 'venue_reserved_comedians', 'show_access', 'show_reserved_comedians'] LOOP
    IF has_table_privilege('anon', t, 'SELECT') OR has_table_privilege('authenticated', t, 'SELECT')
       OR has_table_privilege('authenticated', t, 'INSERT') OR NOT has_table_privilege('service_role', t, 'INSERT') THEN
      RAISE EXCEPTION '039: % has the wrong privileges', t;
    END IF;
  END LOOP;

  IF has_table_privilege('anon', 'shows', 'INSERT') OR has_table_privilege('authenticated', 'shows', 'INSERT')
     OR has_table_privilege('authenticated', 'shows', 'UPDATE') OR NOT has_table_privilege('authenticated', 'shows', 'SELECT') THEN
    RAISE EXCEPTION '039: shows has the wrong privileges';
  END IF;
END $$;

COMMIT;

-- Check afterwards (expect: 4, 3, false, true):
--   select
--     (select count(*) from pg_tables where tablename in
--        ('venue_access','venue_reserved_comedians','show_access','show_reserved_comedians')) as tables,
--     (select count(*) from pg_trigger where tgname in
--        ('trg_venue_shows_copy_access','trg_spot_requests_reserved_gate','trg_bookings_busking_only')) as triggers,
--     has_function_privilege('authenticated', 'reserved_search(uuid,uuid,text)', 'EXECUTE') as client_can_call,
--     has_function_privilege('service_role', 'apply_to_spot(uuid,uuid)', 'EXECUTE') as api_can_apply;
