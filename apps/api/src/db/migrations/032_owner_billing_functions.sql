-- Migration 032: owner billing functions (Step 2 of the manual-UPI payments work).
-- Apply manually in the Supabase SQL editor after 031d. Safe to re-run (CREATE OR REPLACE).
--
-- Adds functions only: no table, column, index, trigger or setting changes, and
-- nothing here ever sets venue_billing_settings.enabled (an admin switches a
-- venue on). Billing is still off globally until billing_settings is changed.
--
-- What the owner can do through these (all called by the API with the service
-- role; the signed-in owner's id is passed in and CHECKED HERE against
-- venues.owner_id, so a wrong, NULL, comedian or admin id gets 'not_found'):
--   billing_open_batch      open a billing batch: last week, all unbilled, or a date range
--   billing_sync_batch      refresh the drafts of the open batch (safe to repeat)
--   billing_cancel_line     cancel one fee on a draft (typed word 'cancel')
--   billing_restore_line    put a cancelled fee back on a draft
--   billing_discard_batch   throw the open batch away
--   billing_send_bills      send every draft of the open batch that may go
--   billing_set_payee / billing_set_utr_required / billing_set_due_days
--   billing_unbilled_summary(venue)   read-only counts for the owner and admin
--
-- Every function returns jsonb: {success: true, ...} or {success: false, code: ...}.
-- Codes: not_found (also for "not yours"), billing_off, venue_not_active,
-- ambiguous_venue, batch_open, bad_kind, bad_range, nothing_to_bill,
-- state_changed, confirmation_required, bad_category, note_required,
-- source_not_billable, payee_missing, review_needed, nothing_to_send, invalid_upi,
-- invalid_name, invalid_due_days.
--
-- Where the spots come from: venue_shows and spots are tied to the OWNER's user
-- id (venue_producer_id), not to a venue id, so a venue's spots are the shows of
-- venues.owner_id. An owner with more than one venue is refused ('ambiguous_venue')
-- rather than guessed at. "Show has ended" is judged on the venue_shows row in
-- India time (the spots table keeps its own copy of the times; it is not used).
--
-- Amounts only ever come from spot_requests.price_paise_at_accept (locked when
-- the request was accepted). An accepted spot with no known price is counted
-- and shown, never billed. A free spot is a 0 line on a bill that has other fees;
-- a comedian with only free spots gets no bill.

BEGIN;

-- ---------------------------------------------------------------------------
-- Internal helpers (revoked from everyone but service_role below)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_int_owns(p_venue_id uuid, p_actor_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p_actor_id IS NOT NULL
     AND p_venue_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM venues v WHERE v.id = p_venue_id AND v.owner_id = p_actor_id);
$$;

-- One billing session per venue at a time (transaction-scoped, released at commit).
CREATE OR REPLACE FUNCTION billing_int_lock(p_venue_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('billing_venue:' || p_venue_id::text, 0));
$$;

-- NULL when billing may run for this venue, otherwise the refusal code.
CREATE OR REPLACE FUNCTION billing_int_gate(p_venue_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v venues%ROWTYPE;
  g billing_settings%ROWTYPE;
  v_enabled boolean;
BEGIN
  SELECT * INTO v FROM venues WHERE id = p_venue_id;
  IF NOT FOUND OR v.owner_id IS NULL THEN
    RETURN 'not_found';
  END IF;
  SELECT * INTO g FROM billing_settings LIMIT 1;
  IF NOT FOUND OR NOT g.billing_enabled OR g.billing_start_date IS NULL THEN
    RETURN 'billing_off';
  END IF;
  SELECT s.enabled INTO v_enabled FROM venue_billing_settings s WHERE s.venue_id = p_venue_id;
  IF NOT COALESCE(v_enabled, false) THEN
    RETURN 'billing_off';
  END IF;
  IF v.review_status <> 'approved' OR v.is_suspended THEN
    RETURN 'venue_not_active';
  END IF;
  IF (SELECT count(*) FROM venues o WHERE o.owner_id = v.owner_id) > 1 THEN
    RETURN 'ambiguous_venue';
  END IF;
  RETURN NULL;
END;
$$;

-- The spots a venue could bill right now inside a coverage. Decided requests
-- (an active line, or a fee the owner deliberately cancelled) never appear.
-- p_from / p_to NULL = no date limit on that side. Judged on the venue_shows row.
CREATE OR REPLACE FUNCTION billing_int_eligible(
  p_venue_id uuid, p_from date, p_to date, p_until timestamptz
)
RETURNS TABLE (
  request_id uuid, show_id uuid, comedian_id uuid, show_date date,
  start_time time, end_time time, spot_type spot_type_enum,
  amount_paise integer, unpriced boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT r.id, sh.id, r.comedian_id, sh.date, sh.start_time, sh.end_time, s.spot_type,
         COALESCE(r.price_paise_at_accept, 0),
         (r.price_paise_at_accept IS NULL OR (r.price_paise_at_accept = 0 AND s.price IS NULL))
    FROM venues v
    JOIN venue_shows sh ON sh.venue_producer_id = v.owner_id
    JOIN spots s ON s.show_id = sh.id
    JOIN spot_requests r ON r.spot_id = s.id
    CROSS JOIN (SELECT billing_start_date, max_bill_age_days FROM billing_settings LIMIT 1) g
    LEFT JOIN billing_window_unlocks u ON u.venue_id = v.id
   WHERE v.id = p_venue_id
     AND r.status = 'accepted'
     AND NOT sh.is_cancelled
     AND NOT s.is_cancelled
     AND NOT venue_show_is_upcoming(sh.date, sh.end_time)
     AND ((sh.date + sh.end_time) AT TIME ZONE 'Asia/Kolkata') <= p_until
     AND (p_from IS NULL OR sh.date >= p_from)
     AND (p_to IS NULL OR sh.date <= p_to)
     AND g.billing_start_date IS NOT NULL
     AND sh.date >= g.billing_start_date
     AND (((sh.date + sh.end_time) AT TIME ZONE 'Asia/Kolkata') >= now() - make_interval(days => g.max_bill_age_days)
          OR (u.billable_from IS NOT NULL AND sh.date >= u.billable_from))
     AND NOT EXISTS (
       SELECT 1 FROM bill_lines l
        WHERE l.request_id = r.id
          AND (l.active OR l.removed_category IN
               ('paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other'))
     );
$$;

-- md5 of the sorted bill:line:amount list of the active lines of the batch's drafts.
CREATE OR REPLACE FUNCTION billing_int_fingerprint(p_batch_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT md5(COALESCE(string_agg(bi.id::text || ':' || l.id::text || ':' || l.amount_paise::text, ',' ORDER BY bi.id, l.id), ''))
    FROM bills bi
    JOIN bill_lines l ON l.bill_id = bi.id
   WHERE bi.batch_id = p_batch_id AND bi.status = 'draft' AND l.active;
$$;

-- One audit row; the bill, batch and venue snapshots are filled in here and the
-- demo flag by the billing_events trigger.
CREATE OR REPLACE FUNCTION billing_int_event(
  p_action text, p_actor_id uuid, p_actor_role text, p_venue_id uuid,
  p_bill_id uuid, p_batch_id uuid, p_line_id uuid, p_amount integer,
  p_reason text, p_typed boolean, p_from_status text, p_to_status text,
  p_reference text, p_payee text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
  v_venue_name text;
  v_owner uuid;
  v_actor_name text;
BEGIN
  SELECT name, owner_id INTO v_venue_name, v_owner FROM venues WHERE id = p_venue_id;
  IF p_actor_id IS NOT NULL THEN
    SELECT name INTO v_actor_name FROM users WHERE id = p_actor_id;
  END IF;
  IF p_bill_id IS NOT NULL THEN
    SELECT * INTO b FROM bills WHERE id = p_bill_id;
  END IF;

  INSERT INTO billing_events (
    action, bill_id, bill_number, from_status, to_status, amount_paise,
    comedian_id, comedian_name, venue_id, venue_name, venue_owner_id,
    actor_id, actor_role, actor_name, reason, reference, mode,
    payee_upi, revision, batch_id, confirmed_typed, line_id
  ) VALUES (
    p_action, p_bill_id, b.bill_number, p_from_status, p_to_status, p_amount,
    b.comedian_id, b.comedian_name, p_venue_id, v_venue_name, v_owner,
    p_actor_id, p_actor_role, v_actor_name, p_reason, p_reference, b.mode,
    p_payee, b.revision, p_batch_id, p_typed, p_line_id
  );
END;
$$;

-- Release every active line of a draft bill (system release, not an owner decision).
CREATE OR REPLACE FUNCTION billing_int_release_active(p_bill_id uuid, p_category text, p_reason text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  n integer;
BEGIN
  UPDATE bill_lines
     SET active = false, removed_at = now(), removed_by = NULL,
         removed_reason = p_reason, removed_category = p_category
   WHERE bill_id = p_bill_id AND active;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

CREATE OR REPLACE FUNCTION billing_int_void_draft(
  p_bill_id uuid, p_actor_id uuid, p_venue_id uuid, p_batch_id uuid, p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE bills
     SET status = 'void', voided_at = now(), voided_by = p_actor_id, void_reason = p_reason
   WHERE id = p_bill_id AND status = 'draft';
  PERFORM billing_int_event('bill_voided', p_actor_id, 'owner', p_venue_id, p_bill_id, p_batch_id,
                            NULL, NULL, p_reason, NULL, 'draft', 'void', NULL, NULL);
END;
$$;

-- The sync. Caller holds the venue lock and has checked owner, gate and that the
-- batch is open. Releases lines whose source stopped being billable, flags lines
-- whose show changed, adds missing eligible lines (one draft per comedian, never
-- a zero-total draft, never a second draft after a voided one).
CREATE OR REPLACE FUNCTION billing_int_sync(p_batch_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b billing_batches%ROWTYPE;
  v venues%ROWTYPE;
  rec record;
  bl bills%ROWTYPE;
  v_ids uuid[];
  v_id uuid;
  v_released integer := 0;
  v_added integer := 0;
  v_n integer;
  v_flagged integer;
  v_unpriced integer;
  v_name text;
BEGIN
  SELECT * INTO b FROM billing_batches WHERE id = p_batch_id;
  SELECT * INTO v FROM venues WHERE id = b.venue_id;

  -- (b) release lines whose request, spot or show is no longer billable.
  WITH rel AS (
    UPDATE bill_lines l
       SET active = false, removed_at = now(), removed_by = NULL,
           removed_reason = 'The spot or show was cancelled', removed_category = 'source_cancelled'
      FROM bills bi
     WHERE bi.id = l.bill_id AND bi.batch_id = b.id AND bi.status = 'draft' AND l.active
       AND NOT EXISTS (
         SELECT 1
           FROM spot_requests r
           JOIN spots s ON s.id = r.spot_id
           JOIN venue_shows sh ON sh.id = s.show_id
          WHERE r.id = l.request_id AND r.status = 'accepted'
            AND NOT s.is_cancelled AND NOT sh.is_cancelled)
    RETURNING l.id
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_ids FROM rel;
  v_released := COALESCE(array_length(v_ids, 1), 0);
  FOREACH v_id IN ARRAY v_ids LOOP
    PERFORM billing_int_event('line_released_by_system', p_actor_id, 'system', b.venue_id,
      (SELECT bill_id FROM bill_lines WHERE id = v_id), b.id, v_id,
      (SELECT amount_paise FROM bill_lines WHERE id = v_id),
      'source_cancelled', NULL, NULL, NULL, NULL, NULL);
  END LOOP;

  -- (c) stamp lines whose show date or time no longer matches what the line shows.
  UPDATE bill_lines l
     SET source_changed_at = now()
    FROM bills bi, venue_shows sh
   WHERE bi.id = l.bill_id AND bi.batch_id = b.id AND bi.status = 'draft'
     AND l.active AND l.source_changed_at IS NULL
     AND sh.id = l.show_id
     AND (sh.date <> l.show_date OR sh.start_time <> l.start_time OR sh.end_time <> l.end_time);

  -- (a) add missing eligible lines.
  FOR rec IN
    SELECT e.comedian_id, sum(e.amount_paise) AS total
      FROM billing_int_eligible(b.venue_id, b.covers_from, b.covers_to, b.covers_until) e
     WHERE NOT e.unpriced
     GROUP BY e.comedian_id
  LOOP
    SELECT * INTO bl FROM bills
     WHERE batch_id = b.id AND comedian_id = rec.comedian_id AND status <> 'superseded'
     ORDER BY generated_at LIMIT 1;
    IF NOT FOUND THEN
      IF rec.total <= 0 THEN
        CONTINUE;
      END IF;
      SELECT name INTO v_name FROM users WHERE id = rec.comedian_id;
      INSERT INTO bills (venue_id, venue_owner_id, comedian_id, venue_name, comedian_name,
                         week_start, status, mode, is_demo, batch_id)
      VALUES (v.id, v.owner_id, rec.comedian_id, v.name, COALESCE(v_name, 'Comedian'),
              NULL, 'draft',
              CASE WHEN v.name LIKE 'TEST – %' THEN 'test' ELSE 'live' END,
              v.name LIKE 'TEST – %', b.id)
      RETURNING * INTO bl;
    ELSIF bl.status <> 'draft' THEN
      CONTINUE;
    END IF;

    INSERT INTO bill_lines (bill_id, request_id, show_id, venue_name, show_date, start_time,
                            end_time, spot_type, label, amount_paise)
    SELECT bl.id, e.request_id, e.show_id, v.name, e.show_date, e.start_time, e.end_time,
           e.spot_type,
           CASE e.spot_type::text WHEN 'busking' THEN 'Busking spot'
                                  WHEN 'non_busking' THEN 'Non-busking spot'
                                  ELSE 'Hosting' END,
           e.amount_paise
      FROM billing_int_eligible(b.venue_id, b.covers_from, b.covers_to, b.covers_until) e
     WHERE e.comedian_id = rec.comedian_id AND NOT e.unpriced
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_added := v_added + v_n;
  END LOOP;

  -- The review flag follows the lines: set while an active line is flagged.
  UPDATE bills bi
     SET needs_review = EXISTS (SELECT 1 FROM bill_lines l
                                 WHERE l.bill_id = bi.id AND l.active AND l.source_changed_at IS NOT NULL)
   WHERE bi.batch_id = b.id AND bi.status = 'draft'
     AND bi.needs_review IS DISTINCT FROM EXISTS (SELECT 1 FROM bill_lines l
                                 WHERE l.bill_id = bi.id AND l.active AND l.source_changed_at IS NOT NULL);

  SELECT count(*) INTO v_flagged FROM bills WHERE batch_id = b.id AND status = 'draft' AND needs_review;
  SELECT count(*) INTO v_unpriced
    FROM billing_int_eligible(b.venue_id, b.covers_from, b.covers_to, b.covers_until) e WHERE e.unpriced;

  RETURN jsonb_build_object(
    'success', true, 'batch_id', b.id, 'added', v_added, 'released', v_released,
    'flagged_bills', v_flagged, 'unpriced_spots', v_unpriced,
    'fingerprint', billing_int_fingerprint(b.id));
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_open_batch
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_open_batch(
  p_venue_id uuid, p_actor_id uuid, p_kind text,
  p_from date DEFAULT NULL, p_to date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_gate text;
  v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_until timestamptz := now();
  v_from date;
  v_to date;
  v_monday date;
  v_max integer;
  v_open uuid;
  v_comedians integer;
  v_total bigint;
  v_oldest date;
  v_unpriced integer;
  v_batch_id uuid;
  v_sync jsonb;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('week', 'all_unbilled', 'range') THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_kind');
  END IF;
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  v_gate := billing_int_gate(p_venue_id);
  IF v_gate IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'code', v_gate);
  END IF;

  SELECT id INTO v_open FROM billing_batches WHERE venue_id = p_venue_id AND status = 'open';
  IF FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'batch_open', 'batch_id', v_open);
  END IF;

  IF p_kind = 'week' THEN
    -- The previous Monday to Sunday in India time; the client sends no dates.
    v_monday := v_today - (EXTRACT(ISODOW FROM v_today)::integer - 1);
    v_from := v_monday - 7;
    v_to := v_monday - 1;
  ELSIF p_kind = 'range' THEN
    SELECT max_range_days INTO v_max FROM billing_settings LIMIT 1;
    IF p_from IS NULL OR p_to IS NULL OR p_from > p_to OR p_to > v_today
       OR (p_to - p_from + 1) > v_max THEN
      RETURN jsonb_build_object('success', false, 'code', 'bad_range', 'max_days', v_max);
    END IF;
    v_from := p_from;
    v_to := p_to;
  END IF;

  SELECT count(*), COALESCE(sum(t), 0), min(d)
    INTO v_comedians, v_total, v_oldest
    FROM (
      SELECT e.comedian_id, sum(e.amount_paise) AS t, min(e.show_date) AS d
        FROM billing_int_eligible(p_venue_id, v_from, v_to, v_until) e
       WHERE NOT e.unpriced
       GROUP BY e.comedian_id
      HAVING sum(e.amount_paise) > 0
    ) x;
  SELECT count(*) INTO v_unpriced
    FROM billing_int_eligible(p_venue_id, v_from, v_to, v_until) e WHERE e.unpriced;

  IF v_comedians = 0 THEN
    RETURN jsonb_build_object('success', false, 'code', 'nothing_to_bill', 'unpriced_spots', v_unpriced);
  END IF;

  IF p_kind = 'all_unbilled' THEN
    v_from := v_oldest;
    v_to := v_today;
  END IF;

  BEGIN
    INSERT INTO billing_batches (venue_id, created_by, coverage_kind, covers_from, covers_to, covers_until)
    VALUES (p_venue_id, p_actor_id, p_kind, v_from, v_to, v_until)
    RETURNING id INTO v_batch_id;
  EXCEPTION WHEN unique_violation THEN
    SELECT id INTO v_open FROM billing_batches WHERE venue_id = p_venue_id AND status = 'open';
    RETURN jsonb_build_object('success', false, 'code', 'batch_open', 'batch_id', v_open);
  END;

  PERFORM billing_int_event('batch_opened', p_actor_id, 'owner', p_venue_id, NULL, v_batch_id,
                            NULL, v_total::integer, p_kind, NULL, NULL, NULL, NULL, NULL);
  v_sync := billing_int_sync(v_batch_id, p_actor_id);

  RETURN v_sync || jsonb_build_object('covers_from', v_from, 'covers_to', v_to,
                                      'covers_until', v_until, 'kind', p_kind);
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_sync_batch
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_sync_batch(p_batch_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b billing_batches%ROWTYPE;
  v_gate text;
BEGIN
  SELECT * INTO b FROM billing_batches WHERE id = p_batch_id;
  IF NOT FOUND OR NOT billing_int_owns(b.venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM billing_batches WHERE id = p_batch_id FOR UPDATE;
  IF b.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed', 'status', b.status);
  END IF;
  v_gate := billing_int_gate(b.venue_id);
  IF v_gate IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'code', v_gate);
  END IF;
  RETURN billing_int_sync(p_batch_id, p_actor_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_cancel_line / billing_restore_line (drafts of an open batch only)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_cancel_line(
  p_line_id uuid, p_actor_id uuid, p_category text, p_note text, p_confirm text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  l bill_lines%ROWTYPE;
  bi bills%ROWTYPE;
  bt billing_batches%ROWTYPE;
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_reason text;
  v_total bigint;
  v_lines integer;
BEGIN
  SELECT * INTO l FROM bill_lines WHERE id = p_line_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  SELECT * INTO bi FROM bills WHERE id = l.bill_id;
  IF NOT billing_int_owns(bi.venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(bi.venue_id);

  SELECT * INTO l FROM bill_lines WHERE id = p_line_id FOR UPDATE;
  SELECT * INTO bi FROM bills WHERE id = l.bill_id FOR UPDATE;
  SELECT * INTO bt FROM billing_batches WHERE id = bi.batch_id;
  IF bi.status <> 'draft' OR bt.id IS NULL OR bt.status <> 'open' OR NOT l.active THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed', 'status', bi.status);
  END IF;

  IF p_category IS NULL OR p_category NOT IN
     ('paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other') THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_category');
  END IF;
  IF (p_category = 'other' AND (v_note IS NULL OR char_length(v_note) < 3))
     OR (v_note IS NOT NULL AND char_length(v_note) < 3) THEN
    RETURN jsonb_build_object('success', false, 'code', 'note_required');
  END IF;
  -- Typed confirmation (decision Y4): the word 'cancel', any letter case, surrounding spaces ignored.
  IF p_confirm IS NULL OR char_length(p_confirm) > 20 OR lower(btrim(p_confirm)) <> 'cancel' THEN
    RETURN jsonb_build_object('success', false, 'code', 'confirmation_required');
  END IF;

  v_reason := COALESCE(v_note, replace(p_category, '_', ' '));
  UPDATE bill_lines
     SET active = false, removed_at = now(), removed_by = p_actor_id,
         removed_reason = v_reason, removed_category = p_category
   WHERE id = l.id;

  PERFORM billing_int_event('line_cancelled', p_actor_id, 'owner', bi.venue_id, bi.id, bi.batch_id,
                            l.id, l.amount_paise,
                            p_category || COALESCE(': ' || v_note, ''), true, NULL, NULL, NULL, NULL);

  SELECT COALESCE(sum(amount_paise), 0), count(*) INTO v_total, v_lines
    FROM bill_lines WHERE bill_id = bi.id AND active;
  RETURN jsonb_build_object('success', true, 'line_id', l.id, 'bill_id', bi.id,
                            'active_total_paise', v_total, 'active_lines', v_lines,
                            'fingerprint', billing_int_fingerprint(bi.batch_id));
END;
$$;

CREATE OR REPLACE FUNCTION billing_restore_line(p_line_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  l bill_lines%ROWTYPE;
  bi bills%ROWTYPE;
  bt billing_batches%ROWTYPE;
  v_total bigint;
  v_lines integer;
BEGIN
  SELECT * INTO l FROM bill_lines WHERE id = p_line_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  SELECT * INTO bi FROM bills WHERE id = l.bill_id;
  IF NOT billing_int_owns(bi.venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(bi.venue_id);

  SELECT * INTO l FROM bill_lines WHERE id = p_line_id FOR UPDATE;
  SELECT * INTO bi FROM bills WHERE id = l.bill_id FOR UPDATE;
  SELECT * INTO bt FROM billing_batches WHERE id = bi.batch_id;
  IF bi.status <> 'draft' OR bt.id IS NULL OR bt.status <> 'open'
     OR l.active
     OR l.removed_category IS NULL
     OR l.removed_category NOT IN
        ('paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other') THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed', 'status', bi.status);
  END IF;

  -- The source must still be billable, otherwise the next sync would release it again.
  IF NOT EXISTS (
    SELECT 1
      FROM spot_requests r
      JOIN spots s ON s.id = r.spot_id
      JOIN venue_shows sh ON sh.id = s.show_id
     WHERE r.id = l.request_id AND r.status = 'accepted'
       AND NOT s.is_cancelled AND NOT sh.is_cancelled
  ) THEN
    RETURN jsonb_build_object('success', false, 'code', 'source_not_billable');
  END IF;

  PERFORM set_config('billing.line_op', 'restore', true);
  UPDATE bill_lines
     SET active = true, removed_at = NULL, removed_by = NULL,
         removed_reason = NULL, removed_category = NULL
   WHERE id = l.id;
  PERFORM set_config('billing.line_op', '', true);

  PERFORM billing_int_event('line_restored', p_actor_id, 'owner', bi.venue_id, bi.id, bi.batch_id,
                            l.id, l.amount_paise, NULL, NULL, NULL, NULL, NULL, NULL);

  SELECT COALESCE(sum(amount_paise), 0), count(*) INTO v_total, v_lines
    FROM bill_lines WHERE bill_id = bi.id AND active;
  RETURN jsonb_build_object('success', true, 'line_id', l.id, 'bill_id', bi.id,
                            'active_total_paise', v_total, 'active_lines', v_lines,
                            'fingerprint', billing_int_fingerprint(bi.batch_id));
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_discard_batch
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_discard_batch(p_batch_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b billing_batches%ROWTYPE;
  rec record;
  v_released integer := 0;
  v_voided integer := 0;
  v_n integer;
BEGIN
  SELECT * INTO b FROM billing_batches WHERE id = p_batch_id;
  IF NOT FOUND OR NOT billing_int_owns(b.venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM billing_batches WHERE id = p_batch_id FOR UPDATE;
  IF b.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed', 'status', b.status);
  END IF;

  -- Active lines go back to the pool; fees the owner cancelled stay cancelled.
  FOR rec IN SELECT id FROM bills WHERE batch_id = b.id AND status = 'draft' ORDER BY id LOOP
    v_n := billing_int_release_active(rec.id, 'batch_discarded', 'Batch discarded by the owner');
    v_released := v_released + v_n;
    PERFORM billing_int_void_draft(rec.id, p_actor_id, b.venue_id, b.id, 'Batch discarded by the owner');
    v_voided := v_voided + 1;
  END LOOP;

  UPDATE billing_batches SET status = 'discarded', discarded_at = now() WHERE id = b.id;
  PERFORM billing_int_event('batch_discarded', p_actor_id, 'owner', b.venue_id, NULL, b.id,
                            NULL, NULL, 'lines released: ' || v_released, NULL, 'open', 'discarded', NULL, NULL);
  RETURN jsonb_build_object('success', true, 'batch_id', b.id,
                            'released_lines', v_released, 'voided_drafts', v_voided);
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_send_bills
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_send_bills(
  p_batch_id uuid, p_actor_id uuid, p_expected_fingerprint text, p_ack_review boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b billing_batches%ROWTYPE;
  v venues%ROWTYPE;
  s venue_billing_settings%ROWTYPE;
  g billing_settings%ROWTYPE;
  v_gate text;
  v_sync jsonb;
  v_fp text;
  rec record;
  v_send uuid[] := ARRAY[]::uuid[];
  v_void uuid[] := ARRAY[]::uuid[];
  v_held uuid[] := ARRAY[]::uuid[];
  v_held_reason text[] := ARRAY[]::text[];
  v_flagged jsonb := '[]'::jsonb;
  v_open_count integer;
  v_escalated boolean;
  v_due_days integer;
  v_due_at timestamptz;
  v_amount integer;
  v_from date;
  v_to date;
  v_id uuid;
  v_i integer;
  v_total bigint := 0;
  v_held_out jsonb := '[]'::jsonb;
  bl bills%ROWTYPE;
BEGIN
  SELECT * INTO b FROM billing_batches WHERE id = p_batch_id;
  IF NOT FOUND OR NOT billing_int_owns(b.venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM billing_batches WHERE id = p_batch_id FOR UPDATE;
  -- A second send (double click, two tabs) finds the batch no longer open and changes nothing.
  IF b.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed', 'status', b.status);
  END IF;
  v_gate := billing_int_gate(b.venue_id);
  IF v_gate IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'code', v_gate);
  END IF;

  SELECT * INTO v FROM venues WHERE id = b.venue_id;
  SELECT * INTO s FROM venue_billing_settings WHERE venue_id = b.venue_id;
  SELECT * INTO g FROM billing_settings LIMIT 1;
  IF s.payee_upi_id IS NULL OR s.payee_confirmed_at IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'payee_missing');
  END IF;

  -- Sync again right before sending; if anything moved, the owner must look again.
  v_sync := billing_int_sync(b.id, p_actor_id);
  v_fp := v_sync ->> 'fingerprint';
  IF p_expected_fingerprint IS DISTINCT FROM v_fp THEN
    RETURN v_sync || jsonb_build_object('success', false, 'code', 'state_changed', 'status', b.status);
  END IF;

  -- Classify every draft (no change is made until all are classified).
  FOR rec IN
    SELECT bi.id, bi.comedian_id, bi.comedian_name,
           COALESCE(sum(l.amount_paise) FILTER (WHERE l.active), 0) AS total,
           (bi.needs_review OR COALESCE(bool_or(l.source_changed_at IS NOT NULL) FILTER (WHERE l.active), false)) AS flagged
      FROM bills bi
      LEFT JOIN bill_lines l ON l.bill_id = bi.id
     WHERE bi.batch_id = b.id AND bi.status = 'draft'
     GROUP BY bi.id
     ORDER BY bi.id
  LOOP
    IF rec.total <= 0 THEN
      v_void := v_void || rec.id;
      CONTINUE;
    END IF;

    SELECT count(*), COALESCE(bool_or(x.escalation_requested_at IS NOT NULL), false)
      INTO v_open_count, v_escalated
      FROM bills x
     WHERE x.venue_id = b.venue_id AND x.comedian_id = rec.comedian_id
       AND x.status IN ('sent', 'review_requested', 'submitted', 'rejected');
    IF v_escalated THEN
      v_held := v_held || rec.id;
      v_held_reason := v_held_reason || 'escalated'::text;
      CONTINUE;
    END IF;
    IF v_open_count >= g.max_open_bills_per_comedian_venue THEN
      v_held := v_held || rec.id;
      v_held_reason := v_held_reason || 'too_many_open_bills'::text;
      CONTINUE;
    END IF;

    IF rec.flagged THEN
      v_flagged := v_flagged || jsonb_build_array(jsonb_build_object(
        'bill_id', rec.id, 'comedian_name', rec.comedian_name));
    END IF;
    v_send := v_send || rec.id;
  END LOOP;

  IF jsonb_array_length(v_flagged) > 0 AND NOT COALESCE(p_ack_review, false) THEN
    RETURN jsonb_build_object('success', false, 'code', 'review_needed', 'flagged', v_flagged);
  END IF;
  IF COALESCE(array_length(v_send, 1), 0) = 0 THEN
    RETURN jsonb_build_object('success', false, 'code', 'nothing_to_send',
                              'would_void', COALESCE(array_length(v_void, 1), 0),
                              'would_hold', COALESCE(array_length(v_held, 1), 0));
  END IF;

  v_due_days := COALESCE(s.due_days, g.due_days);
  -- 23:59:59 India time on the day due_days after the send date; the clock is the server's.
  v_due_at := (((now() AT TIME ZONE 'Asia/Kolkata')::date + v_due_days) + time '23:59:59')
              AT TIME ZONE 'Asia/Kolkata';

  -- Drafts with nothing to pay: void, lines released.
  FOREACH v_id IN ARRAY v_void LOOP
    PERFORM billing_int_release_active(v_id, 'batch_discarded', 'Nothing to pay on this bill');
    PERFORM billing_int_void_draft(v_id, p_actor_id, b.venue_id, b.id, 'No fees left to bill');
  END LOOP;

  -- Held drafts: not sent, spots go back to the pool (stay billable in a later batch).
  FOR v_i IN 1 .. COALESCE(array_length(v_held, 1), 0) LOOP
    v_id := v_held[v_i];
    PERFORM billing_int_release_active(v_id, 'batch_discarded',
      CASE v_held_reason[v_i] WHEN 'escalated' THEN 'Held: an open bill is with the admin'
                              ELSE 'Held: too many open bills' END);
    PERFORM billing_int_void_draft(v_id, p_actor_id, b.venue_id, b.id,
      CASE v_held_reason[v_i] WHEN 'escalated' THEN 'Held: an open bill is with the admin'
                              ELSE 'Held: too many open bills' END);
    SELECT * INTO bl FROM bills WHERE id = v_id;
    v_held_out := v_held_out || jsonb_build_array(jsonb_build_object(
      'bill_id', v_id, 'comedian_id', bl.comedian_id, 'comedian_name', bl.comedian_name,
      'reason', v_held_reason[v_i]));
  END LOOP;

  -- Send.
  FOREACH v_id IN ARRAY v_send LOOP
    SELECT COALESCE(sum(amount_paise), 0)::integer, min(show_date), max(show_date)
      INTO v_amount, v_from, v_to
      FROM bill_lines WHERE bill_id = v_id AND active;

    UPDATE bills
       SET status = 'sent',
           amount_due_paise = v_amount,
           commission_bps = 0, fee_share_bps = 0, commission_paise = 0, fee_share_paise = 0,
           venue_net_paise = v_amount,
           payment_mode = 'offline',
           sent_at = now(), sent_by = p_actor_id, due_at = v_due_at,
           payee_upi_snapshot = s.payee_upi_id,
           payee_name_snapshot = s.payee_name,
           utr_required_snapshot = s.utr_required,
           due_days_snapshot = v_due_days,
           covers_from = v_from, covers_to = v_to,
           needs_review = false
     WHERE id = v_id AND status = 'draft'
     RETURNING * INTO bl;

    PERFORM billing_int_event('bill_sent', p_actor_id, 'owner', b.venue_id, bl.id, b.id, NULL,
                              v_amount, NULL, NULL, 'draft', 'sent', NULL, s.payee_upi_id);

    INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
    VALUES (bl.comedian_id, 'bill_sent', 'New bill from ' || v.name,
            'You have a new bill of ₹' || to_char(v_amount / 100.0, 'FM99999990.00')
              || ', due ' || to_char(v_due_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY') || '.',
            '/payments', bl.id, 'bill_sent:' || bl.id::text)
    ON CONFLICT (user_id, dedupe_key) DO NOTHING;

    v_total := v_total + v_amount;
  END LOOP;

  UPDATE billing_batches SET status = 'sent', sent_at = now() WHERE id = b.id;

  RETURN jsonb_build_object('success', true, 'batch_id', b.id,
    'sent', COALESCE(array_length(v_send, 1), 0),
    'voided', COALESCE(array_length(v_void, 1), 0),
    'held', v_held_out, 'total_paise', v_total, 'due_at', v_due_at);
END;
$$;

-- ---------------------------------------------------------------------------
-- Settings: payee, UTR rule, due days (create the venue settings row switched OFF)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_set_payee(
  p_venue_id uuid, p_actor_id uuid, p_upi_id text, p_name text, p_confirmed boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_upi text := btrim(COALESCE(p_upi_id, ''));
  v_name text := NULLIF(btrim(COALESCE(p_name, '')), '');
  v_prev text;
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF v_upi !~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9.-]{1,32}$' THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_upi');
  END IF;
  IF v_name IS NOT NULL AND char_length(v_name) NOT BETWEEN 2 AND 80 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_name');
  END IF;
  IF NOT COALESCE(p_confirmed, false) THEN
    RETURN jsonb_build_object('success', false, 'code', 'confirmation_required');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  SELECT payee_upi_id INTO v_prev FROM venue_billing_settings WHERE venue_id = p_venue_id;
  INSERT INTO venue_billing_settings (venue_id, payee_upi_id, payee_name, payee_confirmed_at,
                                      payee_changed_at, updated_by)
  VALUES (p_venue_id, v_upi, v_name, now(), now(), p_actor_id)
  ON CONFLICT (venue_id) DO UPDATE
     SET payee_upi_id = EXCLUDED.payee_upi_id,
         payee_name = EXCLUDED.payee_name,
         payee_confirmed_at = now(),
         payee_changed_at = now(),
         updated_by = p_actor_id;

  PERFORM billing_int_event('payee_changed', p_actor_id, 'owner', p_venue_id, NULL, NULL, NULL, NULL,
                            NULL, NULL, NULL, NULL, v_prev, v_upi);
  RETURN jsonb_build_object('success', true, 'payee_upi_id', v_upi, 'payee_name', v_name);
END;
$$;

CREATE OR REPLACE FUNCTION billing_set_utr_required(p_venue_id uuid, p_actor_id uuid, p_required boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prev boolean;
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF p_required IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_kind');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  SELECT utr_required INTO v_prev FROM venue_billing_settings WHERE venue_id = p_venue_id;
  INSERT INTO venue_billing_settings (venue_id, utr_required, utr_setting_changed_at, updated_by)
  VALUES (p_venue_id, p_required, now(), p_actor_id)
  ON CONFLICT (venue_id) DO UPDATE
     SET utr_required = EXCLUDED.utr_required,
         utr_setting_changed_at = CASE WHEN venue_billing_settings.utr_required IS DISTINCT FROM EXCLUDED.utr_required
                                       THEN now() ELSE venue_billing_settings.utr_setting_changed_at END,
         updated_by = p_actor_id;

  IF v_prev IS DISTINCT FROM p_required AND NOT (v_prev IS NULL AND NOT p_required) THEN
    PERFORM billing_int_event('utr_setting_changed', p_actor_id, 'owner', p_venue_id, NULL, NULL, NULL, NULL,
                              CASE WHEN p_required THEN 'required' ELSE 'optional' END,
                              NULL, NULL, NULL, NULL, NULL);
  END IF;
  RETURN jsonb_build_object('success', true, 'utr_required', p_required);
END;
$$;

-- NULL = use the global default; otherwise 3 to 14.
CREATE OR REPLACE FUNCTION billing_set_due_days(p_venue_id uuid, p_actor_id uuid, p_due_days integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF p_due_days IS NOT NULL AND p_due_days NOT BETWEEN 3 AND 14 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_due_days');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  INSERT INTO venue_billing_settings (venue_id, due_days, updated_by)
  VALUES (p_venue_id, p_due_days::smallint, p_actor_id)
  ON CONFLICT (venue_id) DO UPDATE
     SET due_days = EXCLUDED.due_days, updated_by = p_actor_id;
  RETURN jsonb_build_object('success', true, 'due_days', p_due_days);
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_unbilled_summary (read-only; the API checks who may ask)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_unbilled_summary(p_venue_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_gate text := billing_int_gate(p_venue_id);
  g billing_settings%ROWTYPE;
  v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_spots integer;
  v_comedians integer;
  v_total bigint;
  v_oldest date;
  v_unpriced integer;
  v_batch billing_batches%ROWTYPE;
  v_held jsonb;
BEGIN
  IF v_gate = 'not_found' THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF v_gate IS NOT NULL THEN
    RETURN jsonb_build_object('success', true, 'enabled', false, 'reason', v_gate);
  END IF;
  SELECT * INTO g FROM billing_settings LIMIT 1;

  -- Only comedians who would get a bill above 0 count, like the open function.
  SELECT COALESCE(sum(n), 0), count(*), COALESCE(sum(t), 0), min(d)
    INTO v_spots, v_comedians, v_total, v_oldest
    FROM (
      SELECT e.comedian_id, count(*) AS n, sum(e.amount_paise) AS t, min(e.show_date) AS d
        FROM billing_int_eligible(p_venue_id, NULL, NULL, now()) e
       WHERE NOT e.unpriced
       GROUP BY e.comedian_id
      HAVING sum(e.amount_paise) > 0
    ) x;
  SELECT count(*) INTO v_unpriced
    FROM billing_int_eligible(p_venue_id, NULL, NULL, now()) e WHERE e.unpriced;

  SELECT * INTO v_batch FROM billing_batches WHERE venue_id = p_venue_id AND status = 'open';

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'comedian_id', h.comedian_id, 'comedian_name', h.name, 'spots', h.n, 'reason', h.reason)), '[]'::jsonb)
    INTO v_held
    FROM (
      SELECT e.comedian_id, u.name, count(*) AS n,
             CASE WHEN bool_or(o.esc) THEN 'escalated' ELSE 'too_many_open_bills' END AS reason
        FROM billing_int_eligible(p_venue_id, NULL, NULL, now()) e
        JOIN users u ON u.id = e.comedian_id
        JOIN LATERAL (
          SELECT count(*) AS c, COALESCE(bool_or(x.escalation_requested_at IS NOT NULL), false) AS esc
            FROM bills x
           WHERE x.venue_id = p_venue_id AND x.comedian_id = e.comedian_id
             AND x.status IN ('sent', 'review_requested', 'submitted', 'rejected')
        ) o ON (o.esc OR o.c >= g.max_open_bills_per_comedian_venue)
       WHERE NOT e.unpriced
       GROUP BY e.comedian_id, u.name
    ) h;

  RETURN jsonb_build_object(
    'success', true, 'enabled', true,
    'spots', v_spots, 'comedians', v_comedians, 'total_paise', v_total,
    'oldest_show_date', v_oldest,
    'days_waiting', CASE WHEN v_oldest IS NULL THEN NULL ELSE v_today - v_oldest END,
    'unpriced_spots', v_unpriced,
    'open_batch', CASE WHEN v_batch.id IS NULL THEN NULL
                       ELSE jsonb_build_object('id', v_batch.id, 'opened_at', v_batch.created_at,
                            'hours_open', floor(extract(epoch FROM (now() - v_batch.created_at)) / 3600)) END,
    'held', v_held);
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: every function above is for service_role only.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION billing_int_owns(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_lock(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_gate(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_eligible(uuid, date, date, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_fingerprint(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_event(text, uuid, text, uuid, uuid, uuid, uuid, integer, text, boolean, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_release_active(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_void_draft(uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_sync(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_open_batch(uuid, uuid, text, date, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_sync_batch(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_cancel_line(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_restore_line(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_discard_batch(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_send_bills(uuid, uuid, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_set_payee(uuid, uuid, text, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_set_utr_required(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_set_due_days(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_unbilled_summary(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION billing_int_owns(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_lock(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_gate(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_eligible(uuid, date, date, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_fingerprint(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_event(text, uuid, text, uuid, uuid, uuid, uuid, integer, text, boolean, text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_release_active(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_void_draft(uuid, uuid, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_sync(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_open_batch(uuid, uuid, text, date, date) TO service_role;
GRANT EXECUTE ON FUNCTION billing_sync_batch(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_cancel_line(uuid, uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION billing_restore_line(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_discard_batch(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_send_bills(uuid, uuid, text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION billing_set_payee(uuid, uuid, text, text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION billing_set_utr_required(uuid, uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION billing_set_due_days(uuid, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION billing_unbilled_summary(uuid) TO service_role;

-- Abort the whole migration if any of these is reachable by anon or authenticated,
-- or not by service_role (same check as 024, 029 and 031d).
DO $$
DECLARE
  f regprocedure;
  names text[] := ARRAY[
    'billing_int_owns(uuid,uuid)', 'billing_int_lock(uuid)', 'billing_int_gate(uuid)',
    'billing_int_eligible(uuid,date,date,timestamptz)', 'billing_int_fingerprint(uuid)',
    'billing_int_event(text,uuid,text,uuid,uuid,uuid,uuid,integer,text,boolean,text,text,text,text)',
    'billing_int_release_active(uuid,text,text)', 'billing_int_void_draft(uuid,uuid,uuid,uuid,text)',
    'billing_int_sync(uuid,uuid)', 'billing_open_batch(uuid,uuid,text,date,date)',
    'billing_sync_batch(uuid,uuid)', 'billing_cancel_line(uuid,uuid,text,text,text)',
    'billing_restore_line(uuid,uuid)', 'billing_discard_batch(uuid,uuid)',
    'billing_send_bills(uuid,uuid,text,boolean)', 'billing_set_payee(uuid,uuid,text,text,boolean)',
    'billing_set_utr_required(uuid,uuid,boolean)', 'billing_set_due_days(uuid,uuid,integer)',
    'billing_unbilled_summary(uuid)'
  ];
  n text;
BEGIN
  FOREACH n IN ARRAY names LOOP
    f := n::regprocedure;
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION '032: % has the wrong privileges', n;
    END IF;
  END LOOP;
END $$;

COMMIT;

-- ---------------------------------------------------------------------------
-- Read-only check to run afterwards (expect: functions 19, venues_enabled 0 or only the
-- TEST venue during the live test, open_batches 0, real_bills 0):
--   select
--     (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--        where n.nspname = 'public' and p.proname in (
--          'billing_int_owns','billing_int_lock','billing_int_gate','billing_int_eligible',
--          'billing_int_fingerprint','billing_int_event','billing_int_release_active',
--          'billing_int_void_draft','billing_int_sync','billing_open_batch','billing_sync_batch',
--          'billing_cancel_line','billing_restore_line','billing_discard_batch','billing_send_bills',
--          'billing_set_payee','billing_set_utr_required','billing_set_due_days',
--          'billing_unbilled_summary')) as functions,
--     (select count(*) from venue_billing_settings where enabled) as venues_enabled,
--     (select count(*) from billing_batches where status = 'open') as open_batches,
--     (select count(*) from bills where not is_demo) as real_bills;
-- ---------------------------------------------------------------------------
