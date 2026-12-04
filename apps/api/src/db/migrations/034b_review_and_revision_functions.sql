-- Migration 034b: review requests, replies, revised bills, clearing a bill and
-- asking for the admin (Step 7 of the manual-UPI payments work). Apply manually
-- in the Supabase SQL editor after 034. Safe to re-run (CREATE OR REPLACE).
--
-- Adds functions only: no table, column, index, trigger or setting changes.
--
--   billing_request_review      the bill's comedian asks for a review
--   billing_answer_review       the bill's venue owner replies; the bill goes back to 'sent'
--   billing_revise_bill         the owner replaces the bill: cancels fees, or adds
--                               cancelled fees back (never both)
--   billing_clear_bill          the owner waives the bill, or records it as received
--                               outside the app
--   billing_request_admin_look  the comedian asks for the admin, once rounds are used up
--   billing_int_grace_due       internal: the due date after a reply or a revision
--
-- All are called by the API with the service role. The signed-in user's id is
-- passed in and CHECKED HERE against the bill. Reviews, replies, clearing and
-- revisions that remove fees do not depend on billing still being switched on or
-- on the venue's standing; adding a fee back does.
--
-- Each returns jsonb: {success: true, ...} or {success: false, code}.
-- Codes: not_found (also for "not yours"), state_changed, invalid_message,
-- rounds_exhausted, cooldown, not_yet, bad_action, invalid_reason,
-- confirmation_required, mixed_revision, nothing_to_change, note_required,
-- bad_lines, bad_category, line_note_required, already_reinstated,
-- source_not_billable, revisions_exhausted, last_line, nothing_to_pay, and for
-- adding fees back billing_off, venue_not_active, ambiguous_venue.
-- A refusal changes nothing.

BEGIN;

-- 23:59:59 India time, revision_grace_days after today, unless the bill's own
-- due date is already later.
CREATE OR REPLACE FUNCTION billing_int_grace_due(p_due timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT GREATEST(
    p_due,
    ((((now() AT TIME ZONE 'Asia/Kolkata')::date
       + (SELECT revision_grace_days FROM billing_settings LIMIT 1)::integer) + time '23:59:59')
     AT TIME ZONE 'Asia/Kolkata'));
$$;

-- ---------------------------------------------------------------------------
-- billing_request_review (comedian)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_request_review(
  p_bill_id uuid, p_actor_id uuid, p_message text,
  p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- Wait between two messages from the comedian on one bill and its revisions.
  c_cooldown constant interval := interval '10 minutes';
  b bills%ROWTYPE;
  g billing_settings%ROWTYPE;
  v_message text := btrim(COALESCE(p_message, ''), E' \t\r\n');
  v_last timestamptz;
  v_message_id uuid;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR p_actor_id IS NULL OR b.comedian_id <> p_actor_id OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;

  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status NOT IN ('sent', 'rejected') THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;

  SELECT * INTO g FROM billing_settings LIMIT 1;
  IF b.review_rounds >= g.review_rounds_max THEN
    RETURN jsonb_build_object('success', false, 'code', 'rounds_exhausted');
  END IF;
  IF char_length(v_message) < 20 OR char_length(v_message) > 1000 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_message');
  END IF;
  SELECT max(m.created_at) INTO v_last
    FROM bill_messages m WHERE m.root_bill_id = b.root_bill_id AND m.author_role = 'comedian';
  IF v_last IS NOT NULL AND v_last + c_cooldown > now() THEN
    RETURN jsonb_build_object('success', false, 'code', 'cooldown',
      'retry_after_seconds', ceil(extract(epoch FROM (v_last + c_cooldown - now())))::integer);
  END IF;

  UPDATE bills SET status = 'review_requested', review_rounds = review_rounds + 1 WHERE id = b.id;
  INSERT INTO bill_messages (bill_id, root_bill_id, revision, author_id, author_role, kind, body, created_at)
  VALUES (b.id, b.root_bill_id, b.revision, p_actor_id, 'comedian', 'review_request', v_message, now())
  RETURNING id INTO v_message_id;

  -- The text lives in bill_messages only; the audit row points at it.
  PERFORM billing_int_event('review_requested', p_actor_id, 'comedian', b.venue_id, b.id, b.batch_id,
                            NULL, b.amount_due_paise, NULL, NULL, b.status::text, 'review_requested',
                            v_message_id::text, NULL);

  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  VALUES (b.venue_owner_id, 'review_requested', 'Review requested on bill ' || b.bill_number,
          b.comedian_name || ' asked you to check bill ' || b.bill_number || '. Open the bill to read the message.',
          '/payments', b.id, 'review_requested:' || v_message_id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'status', 'review_requested',
                            'review_rounds_left', g.review_rounds_max - b.review_rounds - 1);
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_answer_review (venue owner: reply only)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_answer_review(
  p_bill_id uuid, p_actor_id uuid, p_reply text,
  p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
  v_reply text := btrim(COALESCE(p_reply, ''), E' \t\r\n');
  v_due timestamptz;
  v_message_id uuid;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR p_actor_id IS NULL OR b.venue_owner_id <> p_actor_id OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;

  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status <> 'review_requested' THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;
  IF char_length(v_reply) < 5 OR char_length(v_reply) > 1000 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_message');
  END IF;

  v_due := billing_int_grace_due(b.due_at);
  UPDATE bills SET status = 'sent', due_at = v_due WHERE id = b.id;
  INSERT INTO bill_messages (bill_id, root_bill_id, revision, author_id, author_role, kind, body, created_at)
  VALUES (b.id, b.root_bill_id, b.revision, p_actor_id, 'owner', 'owner_reply', v_reply, now())
  RETURNING id INTO v_message_id;

  PERFORM billing_int_event('review_answered', p_actor_id, 'owner', b.venue_id, b.id, b.batch_id,
                            NULL, b.amount_due_paise, NULL, NULL, 'review_requested', 'sent',
                            v_message_id::text, NULL);

  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  VALUES (b.comedian_id, 'review_answered', 'Reply from ' || b.venue_name,
          b.venue_name || ' replied about bill ' || b.bill_number || '. It is due '
            || to_char(v_due AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY') || '. Open the bill to read the reply.',
          '/payments', b.id, 'review_answered:' || v_message_id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'status', 'sent', 'due_at', v_due);
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_revise_bill (venue owner)
-- ---------------------------------------------------------------------------
-- p_cancel    [{"line_id": uuid, "category": owner category, "note": text}, ...]
--             category and note are ignored for a fee whose spot or show was
--             cancelled (it is recorded as a system release).
-- p_reinstate ids of fees the owner cancelled earlier, to add back.
-- Exactly one of the two is used. The old bill becomes 'superseded' and a new
-- row, already 'sent', replaces it in the same transaction.

CREATE OR REPLACE FUNCTION billing_revise_bill(
  p_bill_id uuid, p_actor_id uuid, p_cancel jsonb, p_reinstate uuid[], p_note text,
  p_confirm text, p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_owner_cats constant text[] :=
    ARRAY['paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other'];
  b bills%ROWTYPE;
  n bills%ROWTYPE;
  g billing_settings%ROWTYPE;
  l bill_lines%ROWTYPE;
  v_note text := btrim(COALESCE(p_note, ''), E' \t\r\n');
  v_cancel jsonb := COALESCE(p_cancel, '[]'::jsonb);
  v_reinstate uuid[] := COALESCE(p_reinstate, ARRAY[]::uuid[]);
  v_cancel_ids uuid[] := ARRAY[]::uuid[];
  v_item jsonb;
  v_id uuid;
  v_line_note text;
  v_category text;
  v_billable boolean;
  v_only_cancelled_shows boolean := true;
  v_gate text;
  v_new_id uuid;
  v_line_id uuid;
  v_total integer;
  v_from date;
  v_to date;
  v_flagged boolean;
  v_due timestamptz;
  v_root_number text;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR p_actor_id IS NULL OR b.venue_owner_id <> p_actor_id OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  -- Hold the shows, spots and requests behind this bill still (before locking the
  -- bill itself): a cancellation arriving now waits, then flags the new lines.
  PERFORM 1
     FROM bill_lines x
     JOIN spot_requests r ON r.id = x.request_id
     JOIN spots s ON s.id = r.spot_id
     JOIN venue_shows sh ON sh.id = s.show_id
    WHERE x.bill_id = p_bill_id
      FOR SHARE OF r, s, sh;
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;

  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status NOT IN ('sent', 'review_requested', 'rejected') THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;

  IF jsonb_typeof(v_cancel) <> 'array' THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_lines');
  END IF;
  IF jsonb_array_length(v_cancel) > 0 AND cardinality(v_reinstate) > 0 THEN
    RETURN jsonb_build_object('success', false, 'code', 'mixed_revision');
  END IF;
  IF jsonb_array_length(v_cancel) = 0 AND cardinality(v_reinstate) = 0 THEN
    RETURN jsonb_build_object('success', false, 'code', 'nothing_to_change');
  END IF;
  IF char_length(v_note) < 5 OR char_length(v_note) > 1000 THEN
    RETURN jsonb_build_object('success', false, 'code', 'note_required');
  END IF;

  -- Fees to cancel: active lines of this bill, each once.
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_cancel) LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR NOT COALESCE(lower(v_item ->> 'line_id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false) THEN
      RETURN jsonb_build_object('success', false, 'code', 'bad_lines');
    END IF;
    v_id := (v_item ->> 'line_id')::uuid;
    SELECT * INTO l FROM bill_lines WHERE id = v_id AND bill_id = b.id AND active;
    IF NOT FOUND OR v_id = ANY (v_cancel_ids) THEN
      RETURN jsonb_build_object('success', false, 'code', 'bad_lines');
    END IF;
    v_cancel_ids := v_cancel_ids || v_id;
    v_billable := EXISTS (
      SELECT 1 FROM spot_requests r
        JOIN spots s ON s.id = r.spot_id
        JOIN venue_shows sh ON sh.id = s.show_id
       WHERE r.id = l.request_id AND r.status = 'accepted' AND NOT s.is_cancelled AND NOT sh.is_cancelled);
    IF v_billable THEN
      v_only_cancelled_shows := false;
      v_category := v_item ->> 'category';
      v_line_note := NULLIF(btrim(COALESCE(v_item ->> 'note', ''), E' \t\r\n'), '');
      IF v_category IS NULL OR NOT (v_category = ANY (c_owner_cats)) THEN
        RETURN jsonb_build_object('success', false, 'code', 'bad_category');
      END IF;
      IF (v_category = 'other' AND v_line_note IS NULL)
         OR (v_line_note IS NOT NULL AND char_length(v_line_note) NOT BETWEEN 3 AND 500) THEN
        RETURN jsonb_build_object('success', false, 'code', 'line_note_required');
      END IF;
    END IF;
  END LOOP;

  -- Fees to add back: owner-cancelled lines of this bill (every revision carries
  -- them forward), each once, never one that was already added back.
  IF cardinality(v_reinstate) > 0 THEN
    v_only_cancelled_shows := false;
    IF array_position(v_reinstate, NULL) IS NOT NULL
       OR (SELECT count(DISTINCT x) FROM unnest(v_reinstate) AS x) <> cardinality(v_reinstate) THEN
      RETURN jsonb_build_object('success', false, 'code', 'bad_lines');
    END IF;
    FOREACH v_id IN ARRAY v_reinstate LOOP
      SELECT * INTO l FROM bill_lines
       WHERE id = v_id AND bill_id = b.id AND NOT active AND removed_category = ANY (c_owner_cats);
      IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'bad_lines');
      END IF;
      IF l.reinstated THEN
        RETURN jsonb_build_object('success', false, 'code', 'already_reinstated');
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM spot_requests r
          JOIN spots s ON s.id = r.spot_id
          JOIN venue_shows sh ON sh.id = s.show_id
         WHERE r.id = l.request_id AND r.status = 'accepted' AND NOT s.is_cancelled AND NOT sh.is_cancelled
      ) THEN
        RETURN jsonb_build_object('success', false, 'code', 'source_not_billable');
      END IF;
    END LOOP;
    v_gate := billing_int_gate(b.venue_id);
    IF v_gate IS NOT NULL THEN
      RETURN jsonb_build_object('success', false, 'code', v_gate);
    END IF;
  END IF;

  -- The cap on revisions. Removing only fees for cancelled spots or shows is
  -- always allowed, so such a fee can never get stuck on a bill.
  SELECT * INTO g FROM billing_settings LIMIT 1;
  IF b.revision > g.max_revisions_per_bill AND NOT v_only_cancelled_shows THEN
    RETURN jsonb_build_object('success', false, 'code', 'revisions_exhausted');
  END IF;

  -- What will be left to pay.
  IF NOT EXISTS (SELECT 1 FROM bill_lines x
                  WHERE x.bill_id = b.id AND ((x.active AND NOT x.id = ANY (v_cancel_ids)) OR x.id = ANY (v_reinstate))) THEN
    RETURN jsonb_build_object('success', false, 'code', 'last_line');
  END IF;
  SELECT COALESCE(sum(x.amount_paise), 0)::integer INTO v_total
    FROM bill_lines x
   WHERE x.bill_id = b.id AND ((x.active AND NOT x.id = ANY (v_cancel_ids)) OR x.id = ANY (v_reinstate));
  IF v_total <= 0 THEN
    RETURN jsonb_build_object('success', false, 'code', 'nothing_to_pay');
  END IF;

  -- Typed confirmation (decision Y4), once for the whole revision.
  IF cardinality(v_cancel_ids) > 0
     AND (p_confirm IS NULL OR char_length(p_confirm) > 20 OR lower(btrim(p_confirm)) <> 'cancel') THEN
    RETURN jsonb_build_object('success', false, 'code', 'confirmation_required');
  END IF;

  -- The writes. The old bill is replaced first (its comedian may hold only one
  -- live bill per batch); the commit-time check requires the replacement.
  PERFORM set_config('billing.line_op', 'revise', true);
  UPDATE bills SET status = 'superseded' WHERE id = b.id;

  INSERT INTO bills (venue_id, venue_owner_id, comedian_id, venue_name, comedian_name,
                     week_start, status, mode, is_demo, batch_id, supersedes_bill_id)
  VALUES (b.venue_id, b.venue_owner_id, b.comedian_id, b.venue_name, b.comedian_name,
          b.week_start, 'draft', b.mode, b.is_demo, b.batch_id, b.id)
  RETURNING id INTO v_new_id;

  FOR l IN SELECT * FROM bill_lines WHERE bill_id = b.id ORDER BY show_date, start_time, id LOOP
    -- Free the old line first: a spot has one decision line at a time.
    IF l.active THEN
      UPDATE bill_lines
         SET active = false, removed_at = now(), removed_by = NULL,
             removed_reason = 'Replaced by a revised bill', removed_category = 'superseded'
       WHERE id = l.id;
    ELSIF l.removed_category = ANY (c_owner_cats) THEN
      UPDATE bill_lines SET removed_category = 'superseded' WHERE id = l.id;
    END IF;

    v_billable := EXISTS (
      SELECT 1 FROM spot_requests r
        JOIN spots s ON s.id = r.spot_id
        JOIN venue_shows sh ON sh.id = s.show_id
       WHERE r.id = l.request_id AND r.status = 'accepted' AND NOT s.is_cancelled AND NOT sh.is_cancelled);

    IF l.active AND l.id = ANY (v_cancel_ids) THEN
      SELECT value INTO v_item FROM jsonb_array_elements(v_cancel)
       WHERE (value ->> 'line_id')::uuid = l.id;
      IF v_billable THEN
        v_category := v_item ->> 'category';
        v_line_note := NULLIF(btrim(COALESCE(v_item ->> 'note', ''), E' \t\r\n'), '');
      ELSE
        v_category := 'source_cancelled';
        v_line_note := NULL;
      END IF;
      INSERT INTO bill_lines (bill_id, request_id, show_id, venue_name, show_date, start_time, end_time,
                              spot_type, label, amount_paise, reinstated, source_changed_at,
                              active, removed_at, removed_by, removed_reason, removed_category)
      VALUES (v_new_id, l.request_id, l.show_id, l.venue_name, l.show_date, l.start_time, l.end_time,
              l.spot_type, l.label, l.amount_paise, l.reinstated, l.source_changed_at,
              false, now(), CASE WHEN v_billable THEN p_actor_id END,
              CASE WHEN v_billable THEN COALESCE(v_line_note, replace(v_category, '_', ' '))
                   ELSE 'The spot or show was cancelled' END,
              v_category)
      RETURNING id INTO v_line_id;
      IF v_billable THEN
        PERFORM billing_int_event('line_cancelled', p_actor_id, 'owner', b.venue_id, v_new_id, b.batch_id,
          v_line_id, l.amount_paise, v_category || COALESCE(': ' || v_line_note, ''), true,
          NULL, NULL, NULL, NULL);
      ELSE
        PERFORM billing_int_event('line_released_by_system', p_actor_id, 'system', b.venue_id, v_new_id,
          b.batch_id, v_line_id, l.amount_paise, 'source_cancelled', true, NULL, NULL, NULL, NULL);
      END IF;
    ELSIF l.active THEN
      -- Kept. A warning stays with the fee; a cancellation not yet marked is marked now.
      INSERT INTO bill_lines (bill_id, request_id, show_id, venue_name, show_date, start_time, end_time,
                              spot_type, label, amount_paise, reinstated, source_changed_at)
      VALUES (v_new_id, l.request_id, l.show_id, l.venue_name, l.show_date, l.start_time, l.end_time,
              l.spot_type, l.label, l.amount_paise, l.reinstated,
              COALESCE(l.source_changed_at, CASE WHEN NOT v_billable THEN now() END));
    ELSIF l.id = ANY (v_reinstate) THEN
      INSERT INTO bill_lines (bill_id, request_id, show_id, venue_name, show_date, start_time, end_time,
                              spot_type, label, amount_paise, reinstated)
      VALUES (v_new_id, l.request_id, l.show_id, l.venue_name, l.show_date, l.start_time, l.end_time,
              l.spot_type, l.label, l.amount_paise, true)
      RETURNING id INTO v_line_id;
      PERFORM billing_int_event('line_restored', p_actor_id, 'owner', b.venue_id, v_new_id, b.batch_id,
        v_line_id, l.amount_paise, NULL, NULL, NULL, NULL, NULL, NULL);
    ELSE
      -- Cancelled earlier: carried forward as it was, so it can never be billed again.
      INSERT INTO bill_lines (bill_id, request_id, show_id, venue_name, show_date, start_time, end_time,
                              spot_type, label, amount_paise, reinstated, source_changed_at,
                              active, removed_at, removed_by, removed_reason, removed_category)
      VALUES (v_new_id, l.request_id, l.show_id, l.venue_name, l.show_date, l.start_time, l.end_time,
              l.spot_type, l.label, l.amount_paise, l.reinstated, l.source_changed_at,
              false, l.removed_at, l.removed_by, l.removed_reason, l.removed_category);
    END IF;
  END LOOP;

  SELECT min(show_date), max(show_date), bool_or(source_changed_at IS NOT NULL)
    INTO v_from, v_to, v_flagged
    FROM bill_lines WHERE bill_id = v_new_id AND active;
  v_due := billing_int_grace_due(b.due_at);

  -- Payee, UTR rule and due-days setting are the original bill's; the counters
  -- and any request for the admin travel with the bill.
  UPDATE bills
     SET status = 'sent', amount_due_paise = v_total,
         commission_bps = 0, fee_share_bps = 0, commission_paise = 0, fee_share_paise = 0,
         venue_net_paise = v_total, payment_mode = 'offline',
         sent_at = now(), sent_by = p_actor_id, due_at = v_due,
         payee_upi_snapshot = b.payee_upi_snapshot, payee_name_snapshot = b.payee_name_snapshot,
         utr_required_snapshot = b.utr_required_snapshot, due_days_snapshot = b.due_days_snapshot,
         covers_from = v_from, covers_to = v_to,
         review_rounds = b.review_rounds, reject_count = b.reject_count,
         escalation_requested_at = b.escalation_requested_at,
         needs_review = COALESCE(v_flagged, false)
   WHERE id = v_new_id
   RETURNING * INTO n;
  PERFORM set_config('billing.line_op', '', true);

  INSERT INTO bill_messages (bill_id, root_bill_id, revision, author_id, author_role, kind, body, created_at)
  VALUES (n.id, n.root_bill_id, n.revision, p_actor_id, 'owner', 'revision_note', v_note, now());

  PERFORM billing_int_event('bill_revised', p_actor_id, 'owner', n.venue_id, n.id, n.batch_id,
                            NULL, n.amount_due_paise, NULL, cardinality(v_cancel_ids) > 0,
                            b.status::text, 'sent', b.bill_number, n.payee_upi_snapshot);

  SELECT bill_number INTO v_root_number FROM bills WHERE id = n.root_bill_id;
  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  VALUES (n.comedian_id, 'bill_revised', 'Bill revised by ' || n.venue_name,
          'Revision ' || n.revision || ' of ' || v_root_number || ': the amount is now ₹'
            || to_char(n.amount_due_paise / 100.0, 'FM99999990.00')
            || ' (was ₹' || to_char(b.amount_due_paise / 100.0, 'FM99999990.00') || '), due '
            || to_char(v_due AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY') || '. Open the bill to see what changed.',
          '/payments', n.id, 'bill_revised:' || n.id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'status', 'sent', 'bill_id', n.id,
                            'bill_number', n.bill_number, 'revision', n.revision,
                            'amount_due_paise', n.amount_due_paise, 'due_at', v_due);
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_clear_bill (venue owner: waive, or received outside the app)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_clear_bill(
  p_bill_id uuid, p_actor_id uuid, p_action text, p_reason text, p_confirm text,
  p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\r\n');
  v_word text;
  v_status bill_status_enum;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR p_actor_id IS NULL OR b.venue_owner_id <> p_actor_id OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('waive', 'received') THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_action');
  END IF;
  v_word := p_action;
  v_status := CASE p_action WHEN 'waive' THEN 'waived' ELSE 'paid_offline' END::bill_status_enum;

  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF b.status = v_status THEN
    RETURN jsonb_build_object('success', true, 'replayed', true, 'status', b.status);
  END IF;
  -- Not from 'submitted': a payment that was sent in is accepted or rejected.
  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status NOT IN ('sent', 'review_requested', 'rejected') THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;
  IF char_length(v_reason) < 5 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;
  IF p_confirm IS NULL OR char_length(p_confirm) > 20 OR lower(btrim(p_confirm)) <> v_word THEN
    RETURN jsonb_build_object('success', false, 'code', 'confirmation_required');
  END IF;

  -- The lines stay as they are: these spots are never billed again.
  UPDATE bills
     SET status = v_status, cleared_at = now(), cleared_by = p_actor_id, clear_reason = v_reason,
         needs_review = false
   WHERE id = b.id;

  PERFORM billing_int_event(CASE p_action WHEN 'waive' THEN 'bill_waived' ELSE 'bill_cleared_offline' END,
                            p_actor_id, 'owner', b.venue_id, b.id, b.batch_id, NULL, b.amount_due_paise,
                            v_reason, true, b.status::text, v_status::text, NULL, b.payee_upi_snapshot);

  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  VALUES (b.comedian_id,
          CASE p_action WHEN 'waive' THEN 'bill_waived' ELSE 'bill_received_offline' END,
          CASE p_action WHEN 'waive' THEN 'Bill waived by ' || b.venue_name
                        ELSE 'Bill closed by ' || b.venue_name END,
          CASE p_action
            WHEN 'waive' THEN 'You no longer need to pay bill ' || b.bill_number || '. Open the bill to see the reason.'
            ELSE b.venue_name || ' recorded bill ' || b.bill_number
                 || ' as received outside the app. Open the bill to see the note.' END,
          '/payments', b.id,
          'bill_cleared:' || b.id::text || ':' || floor(extract(epoch FROM now()))::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'replayed', false, 'status', v_status);
END;
$$;

-- ---------------------------------------------------------------------------
-- billing_request_admin_look (comedian)
-- ---------------------------------------------------------------------------
-- Allowed once the review rounds or the rejections are used up. Set once; while
-- the bill stays open, new bills to this comedian from this venue are held
-- (billing_send_bills already does that).

CREATE OR REPLACE FUNCTION billing_request_admin_look(
  p_bill_id uuid, p_actor_id uuid, p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
  g billing_settings%ROWTYPE;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR p_actor_id IS NULL OR b.comedian_id <> p_actor_id OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;

  IF b.escalation_requested_at IS NOT NULL AND b.status IN ('sent', 'review_requested', 'submitted', 'rejected') THEN
    RETURN jsonb_build_object('success', true, 'replayed', true, 'status', b.status);
  END IF;
  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status NOT IN ('sent', 'review_requested', 'submitted', 'rejected') THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;
  SELECT * INTO g FROM billing_settings LIMIT 1;
  IF b.review_rounds < g.review_rounds_max AND b.reject_count < g.reject_max THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_yet');
  END IF;

  UPDATE bills SET escalation_requested_at = now() WHERE id = b.id;
  PERFORM billing_int_event('escalation_requested', p_actor_id, 'comedian', b.venue_id, b.id, b.batch_id,
                            NULL, b.amount_due_paise, NULL, NULL, b.status::text, b.status::text, NULL, NULL);
  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  VALUES (b.venue_owner_id, 'escalation_requested', 'Admin requested on bill ' || b.bill_number,
          b.comedian_name || ' asked for the admin to look at bill ' || b.bill_number
            || '. While it is open, new bills to this comedian are held.',
          '/payments', b.id, 'escalation_requested:' || b.id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'replayed', false, 'status', b.status);
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: service_role only.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION billing_int_grace_due(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_request_review(uuid, uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_answer_review(uuid, uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_revise_bill(uuid, uuid, jsonb, uuid[], text, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_clear_bill(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_request_admin_look(uuid, uuid, text, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION billing_int_grace_due(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION billing_request_review(uuid, uuid, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION billing_answer_review(uuid, uuid, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION billing_revise_bill(uuid, uuid, jsonb, uuid[], text, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION billing_clear_bill(uuid, uuid, text, text, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION billing_request_admin_look(uuid, uuid, text, integer) TO service_role;

-- Abort the whole migration if any is reachable by anon or authenticated, or
-- not by service_role.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'billing_int_grace_due(timestamptz)'::regprocedure,
    'billing_request_review(uuid,uuid,text,text,integer)'::regprocedure,
    'billing_answer_review(uuid,uuid,text,text,integer)'::regprocedure,
    'billing_revise_bill(uuid,uuid,jsonb,uuid[],text,text,text,integer)'::regprocedure,
    'billing_clear_bill(uuid,uuid,text,text,text,text,integer)'::regprocedure,
    'billing_request_admin_look(uuid,uuid,text,integer)'::regprocedure
  ] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION '034b: % has the wrong privileges', f;
    END IF;
  END LOOP;
END $$;

COMMIT;

-- ---------------------------------------------------------------------------
-- Read-only check to run afterwards (expect: functions 6, anon_can false,
-- authenticated_can false, service_can true):
--   select
--     count(*) as functions,
--     bool_or(has_function_privilege('anon', p.oid, 'EXECUTE')) as anon_can,
--     bool_or(has_function_privilege('authenticated', p.oid, 'EXECUTE')) as authenticated_can,
--     bool_and(has_function_privilege('service_role', p.oid, 'EXECUTE')) as service_can
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname in ('billing_int_grace_due', 'billing_request_review',
--     'billing_answer_review', 'billing_revise_bill', 'billing_clear_bill', 'billing_request_admin_look');
-- ---------------------------------------------------------------------------
