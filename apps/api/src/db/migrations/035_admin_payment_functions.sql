-- 035: admin payment powers, and one escalation rule used everywhere.
-- Run by hand in the Supabase SQL editor, after 034b. Safe to run again.
-- Additive: new functions, one new audit action, one new status transition
-- (closed_by_admin back to submitted). No table or column changes.
--
-- Escalation is derived, never stored. An open bill (sent, review_requested,
-- submitted, rejected) is escalated when any of these holds:
--   asked            the comedian asked for the admin
--   rejections       reject_count has reached reject_max
--   waiting          submitted or review_requested for escalate_after_days
--   pair_rejections  pair_reject_max rejections between this comedian and venue
--                    within pair_reject_window_days
-- No function here can accept or reject a payment, or create, send or edit a
-- bill's lines or a batch.
--
-- Result codes: not_found, state_changed, not_escalated, invalid_reason,
-- confirmation_required, invalid_date, too_soon, nothing_unbilled, billing_off,
-- venue_not_active, ambiguous_venue, bad_value.

BEGIN;

ALTER TABLE billing_events DROP CONSTRAINT IF EXISTS billing_events_action_check;
ALTER TABLE billing_events ADD CONSTRAINT billing_events_action_check CHECK (action IN (
  'payment_captured', 'payment_refunded', 'payment_flagged',
  'bill_cleared_offline', 'bill_waived', 'bill_reopened', 'bill_voided',
  'bill_sent', 'line_cancelled', 'line_restored', 'line_released_by_system',
  'review_requested', 'review_answered', 'bill_revised',
  'payment_submitted', 'payment_accepted', 'payment_rejected',
  'bill_closed_by_admin', 'proof_viewed_by_admin', 'proof_files_deleted',
  'payee_changed', 'escalation_requested', 'utr_setting_changed',
  'owner_nudged', 'window_unlocked', 'batch_opened', 'batch_discarded',
  'account_deactivated', 'venue_billing_changed'
));

-- ---------------------------------------------------------------------------
-- The escalation rule
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_int_escalation_reasons(p_bill_id uuid)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
  g billing_settings%ROWTYPE;
  v_reasons text[] := ARRAY[]::text[];
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR b.status NOT IN ('sent', 'review_requested', 'submitted', 'rejected') THEN
    RETURN v_reasons;
  END IF;
  SELECT * INTO g FROM billing_settings LIMIT 1;

  IF b.escalation_requested_at IS NOT NULL THEN
    v_reasons := v_reasons || 'asked'::text;
  END IF;
  IF b.reject_count >= g.reject_max THEN
    v_reasons := v_reasons || 'rejections'::text;
  END IF;
  IF b.status IN ('submitted', 'review_requested')
     AND b.status_changed_at <= now() - make_interval(days => g.escalate_after_days) THEN
    v_reasons := v_reasons || 'waiting'::text;
  END IF;
  IF (SELECT count(*) FROM payment_submissions s
       WHERE s.venue_id = b.venue_id AND s.comedian_id = b.comedian_id AND s.status = 'rejected'
         AND s.decided_at > now() - make_interval(days => g.pair_reject_window_days))
     >= g.pair_reject_max THEN
    v_reasons := v_reasons || 'pair_rejections'::text;
  END IF;
  RETURN v_reasons;
END;
$$;

-- The admin queue (read-only; the API checks who may ask).
CREATE OR REPLACE FUNCTION billing_escalated_bills()
RETURNS TABLE (bill_id uuid, reasons text[])
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT b.id, r.reasons
    FROM bills b
    CROSS JOIN LATERAL (SELECT billing_int_escalation_reasons(b.id) AS reasons) r
   WHERE b.status IN ('sent', 'review_requested', 'submitted', 'rejected')
     AND cardinality(r.reasons) > 0
   ORDER BY b.status_changed_at, b.id;
$$;

CREATE OR REPLACE FUNCTION billing_int_is_admin(p_actor_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = p_actor_id AND u.role::text = 'admin');
$$;

-- ---------------------------------------------------------------------------
-- Close and reopen
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_close_bill(
  p_bill_id uuid, p_admin_id uuid, p_reason text, p_confirm text,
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
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR NOT billing_int_is_admin(p_admin_id) OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF b.status = 'closed_by_admin' THEN
    RETURN jsonb_build_object('success', true, 'replayed', true, 'status', b.status);
  END IF;
  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status NOT IN ('sent', 'review_requested', 'submitted', 'rejected') THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;
  IF cardinality(billing_int_escalation_reasons(b.id)) = 0 THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_escalated');
  END IF;
  IF char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;
  IF p_confirm IS NULL OR char_length(p_confirm) > 20 OR lower(btrim(p_confirm)) <> 'close' THEN
    RETURN jsonb_build_object('success', false, 'code', 'confirmation_required');
  END IF;

  -- A payment still waiting stays 'pending': the admin never decides it.
  UPDATE bills
     SET status = 'closed_by_admin', closed_at = now(), closed_by = p_admin_id, close_reason = v_reason
   WHERE id = b.id;
  PERFORM billing_int_event('bill_closed_by_admin', p_admin_id, 'admin', b.venue_id, b.id, b.batch_id,
    NULL, b.amount_due_paise, v_reason, true, b.status::text, 'closed_by_admin', NULL, NULL);

  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  SELECT u, 'bill_closed_by_admin', 'Bill ' || b.bill_number || ' closed by the admin',
         'Nothing more is due on this bill. Reason: ' || v_reason, '/payments', b.id,
         'bill_closed_by_admin:' || b.id::text || ':' || extract(epoch FROM now())::text
    FROM unnest(ARRAY[b.comedian_id, b.venue_owner_id]) AS u
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'status', 'closed_by_admin');
END;
$$;

-- Undo a clearing. Accepted bills are deliberately not reopenable here.
-- A bill closed while a payment was waiting goes back to 'submitted', so the
-- owner still decides that payment; every other bill goes back to 'sent'.
CREATE OR REPLACE FUNCTION billing_reopen_bill(
  p_bill_id uuid, p_admin_id uuid, p_reason text, p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
  g billing_settings%ROWTYPE;
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\r\n');
  v_status bill_status_enum;
  v_due timestamptz;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR NOT billing_int_is_admin(p_admin_id) OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;
  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status NOT IN ('waived', 'paid_offline', 'closed_by_admin') THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;
  IF char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;

  SELECT * INTO g FROM billing_settings LIMIT 1;
  v_status := CASE WHEN EXISTS (SELECT 1 FROM payment_submissions s
                                 WHERE s.bill_id = b.id AND s.status = 'pending')
                   THEN 'submitted' ELSE 'sent' END::bill_status_enum;
  v_due := (((now() AT TIME ZONE 'Asia/Kolkata')::date + COALESCE(b.due_days_snapshot, g.due_days))
            + time '23:59:59') AT TIME ZONE 'Asia/Kolkata';

  UPDATE bills
     SET status = v_status, due_at = v_due, escalation_requested_at = NULL,
         closed_at = NULL, closed_by = NULL, close_reason = NULL,
         cleared_at = NULL, cleared_by = NULL, clear_reason = NULL
   WHERE id = b.id;
  PERFORM billing_int_event('bill_reopened', p_admin_id, 'admin', b.venue_id, b.id, b.batch_id,
    NULL, b.amount_due_paise, v_reason, NULL, b.status::text, v_status::text, NULL, NULL);

  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  SELECT u, 'bill_reopened', 'Bill ' || b.bill_number || ' reopened by the admin',
         'This bill is open again, due ' || to_char(v_due AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY')
           || '. Reason: ' || v_reason,
         '/payments', b.id, 'bill_reopened:' || b.id::text || ':' || extract(epoch FROM now())::text
    FROM unnest(ARRAY[b.comedian_id, b.venue_owner_id]) AS u
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'status', v_status, 'due_at', v_due);
END;
$$;

-- ---------------------------------------------------------------------------
-- Proof views, old spots, reminders, venue switch
-- ---------------------------------------------------------------------------

-- The audit row is written before the caller learns where the file is.
CREATE OR REPLACE FUNCTION billing_log_proof_view(p_file_id uuid, p_admin_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_path text;
  b bills%ROWTYPE;
BEGIN
  IF NOT billing_int_is_admin(p_admin_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  SELECT f.storage_path INTO v_path
    FROM submission_files f WHERE f.id = p_file_id AND f.deleted_at IS NULL;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  SELECT bi.* INTO b
    FROM submission_files f
    JOIN payment_submissions s ON s.id = f.submission_id
    JOIN bills bi ON bi.id = s.bill_id
   WHERE f.id = p_file_id;

  PERFORM billing_int_event('proof_viewed_by_admin', p_admin_id, 'admin', b.venue_id, b.id, b.batch_id,
    NULL, NULL, NULL, NULL, NULL, NULL, p_file_id::text, NULL);
  RETURN jsonb_build_object('success', true, 'storage_path', v_path);
END;
$$;

CREATE OR REPLACE FUNCTION billing_unlock_window(
  p_venue_id uuid, p_billable_from date, p_admin_id uuid, p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\r\n');
BEGIN
  IF NOT billing_int_is_admin(p_admin_id) OR NOT EXISTS (SELECT 1 FROM venues WHERE id = p_venue_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF p_billable_from IS NULL OR p_billable_from > (now() AT TIME ZONE 'Asia/Kolkata')::date THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_date');
  END IF;
  IF char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  INSERT INTO billing_window_unlocks (venue_id, billable_from, unlocked_by, reason)
  VALUES (p_venue_id, p_billable_from, p_admin_id, v_reason)
  ON CONFLICT (venue_id) DO UPDATE
     SET billable_from = EXCLUDED.billable_from, unlocked_by = EXCLUDED.unlocked_by,
         reason = EXCLUDED.reason, created_at = now();
  PERFORM billing_int_event('window_unlocked', p_admin_id, 'admin', p_venue_id, NULL, NULL, NULL, NULL,
    v_reason, NULL, NULL, NULL, p_billable_from::text, NULL);
  RETURN jsonb_build_object('success', true, 'billable_from', p_billable_from);
END;
$$;

-- At most one reminder per venue per 24 hours, and only when there is something to bill.
CREATE OR REPLACE FUNCTION billing_nudge_owner(p_venue_id uuid, p_admin_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v venues%ROWTYPE;
  v_gate text;
  v_spots integer;
BEGIN
  SELECT * INTO v FROM venues WHERE id = p_venue_id;
  IF NOT FOUND OR NOT billing_int_is_admin(p_admin_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  v_gate := billing_int_gate(p_venue_id);
  IF v_gate IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'code', v_gate);
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  IF EXISTS (SELECT 1 FROM billing_events e
              WHERE e.venue_id = p_venue_id AND e.action = 'owner_nudged'
                AND e.reference::timestamptz > now() - interval '24 hours') THEN
    RETURN jsonb_build_object('success', false, 'code', 'too_soon');
  END IF;
  SELECT count(*) INTO v_spots
    FROM billing_int_eligible(p_venue_id, NULL, NULL, now()) e WHERE NOT e.unpriced AND e.amount_paise > 0;
  IF v_spots = 0 THEN
    RETURN jsonb_build_object('success', false, 'code', 'nothing_unbilled');
  END IF;

  PERFORM billing_int_event('owner_nudged', p_admin_id, 'admin', p_venue_id, NULL, NULL, NULL, NULL,
    NULL, NULL, NULL, NULL, now()::text, NULL);
  INSERT INTO notifications (user_id, kind, title, body, link, dedupe_key)
  VALUES (v.owner_id, 'owner_nudged', 'Spots waiting to be billed at ' || v.name,
          v_spots || CASE WHEN v_spots = 1 THEN ' spot is' ELSE ' spots are' END || ' ready to bill.',
          '/home', 'owner_nudged:' || p_venue_id::text || ':' || extract(epoch FROM now())::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;
  RETURN jsonb_build_object('success', true, 'spots', v_spots);
END;
$$;

CREATE OR REPLACE FUNCTION billing_set_venue_enabled(p_venue_id uuid, p_admin_id uuid, p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prev boolean;
BEGIN
  IF NOT billing_int_is_admin(p_admin_id) OR NOT EXISTS (SELECT 1 FROM venues WHERE id = p_venue_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF p_enabled IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_value');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  SELECT enabled INTO v_prev FROM venue_billing_settings WHERE venue_id = p_venue_id;
  INSERT INTO venue_billing_settings (venue_id, enabled, updated_by)
  VALUES (p_venue_id, p_enabled, p_admin_id)
  ON CONFLICT (venue_id) DO UPDATE
     SET enabled = EXCLUDED.enabled, updated_by = p_admin_id, updated_at = now();
  IF COALESCE(v_prev, false) IS DISTINCT FROM p_enabled THEN
    PERFORM billing_int_event('venue_billing_changed', p_admin_id, 'admin', p_venue_id, NULL, NULL, NULL, NULL,
      CASE WHEN p_enabled THEN 'on' ELSE 'off' END, NULL, NULL, NULL, NULL, NULL);
  END IF;
  RETURN jsonb_build_object('success', true, 'enabled', p_enabled);
END;
$$;

-- ---------------------------------------------------------------------------
-- Replaced: copies of the applied functions with one change each
-- ---------------------------------------------------------------------------

-- From 032: a comedian is held by any of the four escalation reasons, not only 'asked'.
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

    SELECT count(*), COALESCE(bool_or(cardinality(billing_int_escalation_reasons(x.id)) > 0), false)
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

-- From 032: the same rule for the owner's "held" list.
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
          SELECT count(*) AS c, COALESCE(bool_or(cardinality(billing_int_escalation_reasons(x.id)) > 0), false) AS esc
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

-- From 031b: adds closed_by_admin to submitted, for a reopen with a payment still waiting.
CREATE OR REPLACE FUNCTION billing_bills_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  parent bills%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT OLD.is_demo THEN
      RAISE EXCEPTION 'A real bill cannot be deleted (%).', OLD.bill_number;
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'A bill must be created as a draft.';
    END IF;
    IF NEW.supersedes_bill_id IS NULL THEN
      NEW.revision := 1;
      NEW.root_bill_id := NEW.id;
    ELSE
      SELECT * INTO parent FROM bills WHERE id = NEW.supersedes_bill_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'The bill being revised does not exist.';
      END IF;
      IF parent.venue_id IS DISTINCT FROM NEW.venue_id
         OR parent.comedian_id IS DISTINCT FROM NEW.comedian_id
         OR parent.venue_owner_id IS DISTINCT FROM NEW.venue_owner_id
         OR parent.batch_id IS DISTINCT FROM NEW.batch_id THEN
        RAISE EXCEPTION 'A revision must keep the venue, comedian, owner and batch of the bill it replaces.';
      END IF;
      NEW.revision := parent.revision + 1;
      NEW.root_bill_id := parent.root_bill_id;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE. Identity never changes, from creation on.
  IF (NEW.id, NEW.bill_number, NEW.mode, NEW.is_demo, NEW.venue_id, NEW.venue_owner_id, NEW.comedian_id,
      NEW.week_start, NEW.venue_name, NEW.comedian_name, NEW.generated_at, NEW.supersedes_bill_id,
      NEW.root_bill_id, NEW.batch_id)
     IS DISTINCT FROM
     (OLD.id, OLD.bill_number, OLD.mode, OLD.is_demo, OLD.venue_id, OLD.venue_owner_id, OLD.comedian_id,
      OLD.week_start, OLD.venue_name, OLD.comedian_name, OLD.generated_at, OLD.supersedes_bill_id,
      OLD.root_bill_id, OLD.batch_id) THEN
    RAISE EXCEPTION 'The identity of a bill (number, venue, comedian, batch, revision chain, names, mode, demo flag) cannot change (%).', OLD.bill_number;
  END IF;

  -- A settled or replaced bill is frozen; only the review flag may change (the
  -- source-change trigger sets it and must never fail the write that fired it).
  -- Reopening is a status change and goes through the whitelist below.
  IF NEW.status = OLD.status
     AND OLD.status IN ('accepted', 'waived', 'paid_offline', 'closed_by_admin', 'superseded', 'void', 'paid', 'refunded') THEN
    IF (to_jsonb(NEW) - 'needs_review' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'needs_review' - 'updated_at') THEN
      RAISE EXCEPTION 'A % bill is frozen and cannot change (%).', OLD.status, OLD.bill_number;
    END IF;
  END IF;

  -- Once a bill has been sent, its money, payee and rule snapshots are frozen for good.
  -- (due_at is not frozen: a reopen restarts the due date.)
  IF OLD.sent_at IS NOT NULL THEN
    IF NEW.amount_due_paise IS DISTINCT FROM OLD.amount_due_paise
       OR NEW.commission_bps IS DISTINCT FROM OLD.commission_bps
       OR NEW.fee_share_bps IS DISTINCT FROM OLD.fee_share_bps
       OR NEW.commission_paise IS DISTINCT FROM OLD.commission_paise
       OR NEW.fee_share_paise IS DISTINCT FROM OLD.fee_share_paise
       OR NEW.venue_net_paise IS DISTINCT FROM OLD.venue_net_paise
       OR NEW.payment_mode IS DISTINCT FROM OLD.payment_mode
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
       OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
       OR NEW.payee_upi_snapshot IS DISTINCT FROM OLD.payee_upi_snapshot
       OR NEW.payee_name_snapshot IS DISTINCT FROM OLD.payee_name_snapshot
       OR NEW.revision IS DISTINCT FROM OLD.revision
       OR NEW.utr_required_snapshot IS DISTINCT FROM OLD.utr_required_snapshot
       OR NEW.due_days_snapshot IS DISTINCT FROM OLD.due_days_snapshot
       OR NEW.covers_from IS DISTINCT FROM OLD.covers_from
       OR NEW.covers_to IS DISTINCT FROM OLD.covers_to THEN
      RAISE EXCEPTION 'The money, payee and rule fields of a sent bill are frozen and cannot change (%).', OLD.bill_number;
    END IF;
  END IF;

  -- Nobody but the bill's own venue owner can ever be recorded as having accepted it.
  IF NEW.accepted_by IS NOT NULL AND NEW.accepted_by <> NEW.venue_owner_id THEN
    RAISE EXCEPTION 'accepted_by can only be the venue owner of the bill (%).', OLD.bill_number;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    -- The transition whitelist (spec section 4). Anything else raises.
    IF NOT EXISTS (
      SELECT 1
        FROM (VALUES
          ('draft', 'sent'), ('draft', 'void'),
          ('sent', 'review_requested'), ('sent', 'submitted'), ('sent', 'superseded'),
          ('sent', 'waived'), ('sent', 'paid_offline'), ('sent', 'closed_by_admin'),
          ('review_requested', 'sent'), ('review_requested', 'superseded'),
          ('review_requested', 'waived'), ('review_requested', 'paid_offline'),
          ('review_requested', 'closed_by_admin'),
          ('submitted', 'accepted'), ('submitted', 'rejected'), ('submitted', 'closed_by_admin'),
          ('rejected', 'submitted'), ('rejected', 'review_requested'), ('rejected', 'superseded'),
          ('rejected', 'waived'), ('rejected', 'paid_offline'), ('rejected', 'closed_by_admin'),
          ('accepted', 'sent'), ('waived', 'sent'), ('paid_offline', 'sent'), ('closed_by_admin', 'sent'),
          ('closed_by_admin', 'submitted')
        ) AS t(f, t)
       WHERE t.f = OLD.status::text AND t.t = NEW.status::text
    ) THEN
      RAISE EXCEPTION 'A bill cannot move from % to % (%).', OLD.status, NEW.status, OLD.bill_number;
    END IF;

    NEW.status_changed_at := now();

    IF OLD.status = 'draft' AND NEW.status = 'sent' AND NEW.payment_mode IS DISTINCT FROM 'offline' THEN
      RAISE EXCEPTION 'A bill is sent with payment_mode offline (payments happen outside the app).';
    END IF;

    -- Rule 5 and its second lock: a bill becomes accepted only with the venue owner's
    -- own accepted submission for this revision, decided after the bill was submitted.
    IF NEW.status = 'accepted' THEN
      IF NOT EXISTS (
        SELECT 1 FROM payment_submissions s
         WHERE s.bill_id = NEW.id
           AND s.status = 'accepted'
           AND s.decided_by = NEW.venue_owner_id
           AND s.revision = NEW.revision
           AND s.decided_at >= OLD.status_changed_at
      ) THEN
        RAISE EXCEPTION 'A bill can only be accepted through its venue owner''s accepted payment submission (%).', OLD.bill_number;
      END IF;
    END IF;

    IF NEW.status = 'submitted' THEN
      IF NOT EXISTS (
        SELECT 1 FROM payment_submissions s
         WHERE s.bill_id = NEW.id AND s.status = 'pending' AND s.revision = NEW.revision
      ) THEN
        RAISE EXCEPTION 'A bill can only be submitted with a pending payment submission (%).', OLD.bill_number;
      END IF;
    END IF;

    IF OLD.status = 'submitted' AND NEW.status = 'rejected' THEN
      IF NOT EXISTS (
        SELECT 1 FROM payment_submissions s
         WHERE s.bill_id = NEW.id
           AND s.status = 'rejected'
           AND s.decided_by = NEW.venue_owner_id
           AND s.decided_at >= OLD.status_changed_at
      ) THEN
        RAISE EXCEPTION 'A bill can only be rejected after its venue owner rejected the submission (%).', OLD.bill_number;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: service_role only.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION billing_int_escalation_reasons(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_escalated_bills() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_is_admin(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_close_bill(uuid, uuid, text, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_reopen_bill(uuid, uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_log_proof_view(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_unlock_window(uuid, date, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_nudge_owner(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_set_venue_enabled(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_send_bills(uuid, uuid, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_unbilled_summary(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_bills_guard() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION billing_int_escalation_reasons(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_escalated_bills() TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_is_admin(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_close_bill(uuid, uuid, text, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION billing_reopen_bill(uuid, uuid, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION billing_log_proof_view(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_unlock_window(uuid, date, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION billing_nudge_owner(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_set_venue_enabled(uuid, uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION billing_send_bills(uuid, uuid, text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION billing_unbilled_summary(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_bills_guard() TO service_role;

-- Abort the whole migration if any is reachable by anon or authenticated, or
-- not by service_role.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'billing_int_escalation_reasons(uuid)'::regprocedure,
    'billing_escalated_bills()'::regprocedure,
    'billing_int_is_admin(uuid)'::regprocedure,
    'billing_close_bill(uuid,uuid,text,text,text,integer)'::regprocedure,
    'billing_reopen_bill(uuid,uuid,text,text,integer)'::regprocedure,
    'billing_log_proof_view(uuid,uuid)'::regprocedure,
    'billing_unlock_window(uuid,date,uuid,text)'::regprocedure,
    'billing_nudge_owner(uuid,uuid)'::regprocedure,
    'billing_set_venue_enabled(uuid,uuid,boolean)'::regprocedure,
    'billing_send_bills(uuid,uuid,text,boolean)'::regprocedure,
    'billing_unbilled_summary(uuid)'::regprocedure,
    'billing_bills_guard()'::regprocedure
  ] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION '035: % has the wrong privileges', f;
    END IF;
  END LOOP;
END $$;

COMMIT;
