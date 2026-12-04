-- Migration 034, part 1: the venue owner decides a submitted payment (Step 6 of
-- the manual-UPI payments work). Apply manually in the Supabase SQL editor after
-- 033. Safe to re-run (CREATE OR REPLACE).
--
-- Adds two functions only: no table, column, index, trigger or setting changes.
--
--   billing_accept_payment   the bill's venue owner accepts a pending submission
--   billing_reject_payment   the bill's venue owner rejects it, with a reason
--
-- Nobody else can accept: there is no admin or system variant, and the bill and
-- submission guards of 031b refuse any other path.
--
-- Both are called by the API with the service role. The signed-in user's id is
-- passed in and CHECKED HERE against bills.venue_owner_id. Neither depends on
-- billing still being switched on, or on the venue's current standing: a bill
-- already sent can always be decided.
--
-- Each returns jsonb: {success: true, status, replayed} or {success: false, code}.
-- Repeating a decision that was already made returns replayed = true, with the
-- bill's current status, and changes nothing.
-- Codes: not_found (also for "not yours"), state_changed, and for accept
-- confirmation_required, amount_mismatch, invalid_utr, utr_in_use; for reject
-- invalid_reason.
-- A refusal changes nothing.

BEGIN;

CREATE OR REPLACE FUNCTION billing_accept_payment(
  p_bill_id uuid, p_submission_id uuid, p_actor_id uuid,
  p_amount_received_paise integer, p_verified_utr text, p_confirmed boolean,
  p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
  s payment_submissions%ROWTYPE;
  v_utr text := NULLIF(btrim(COALESCE(p_verified_utr, '')), '');
  v_actor_name text;
  v_venue_name text;
  v_shas text[];
  v_constraint text;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR p_actor_id IS NULL OR b.venue_owner_id <> p_actor_id OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;

  -- The same per-venue lock as submitting: two decisions, or a decision and a
  -- UTR check, never run side by side.
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;

  SELECT * INTO s FROM payment_submissions WHERE id = p_submission_id AND bill_id = b.id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF s.status = 'accepted' THEN
    RETURN jsonb_build_object('success', true, 'replayed', true, 'status', b.status);
  END IF;

  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status <> 'submitted'
     OR s.status <> 'pending'
     OR s.revision <> b.revision THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;

  IF p_confirmed IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'code', 'confirmation_required');
  END IF;
  IF p_amount_received_paise IS DISTINCT FROM b.amount_due_paise THEN
    RETURN jsonb_build_object('success', false, 'code', 'amount_mismatch');
  END IF;

  -- The owner's own UTR, from their statement. Used once per venue; the same
  -- bill chain (including this submission) may already carry it.
  IF v_utr IS NOT NULL THEN
    IF v_utr !~ '^[0-9]{12}$' THEN
      RETURN jsonb_build_object('success', false, 'code', 'invalid_utr');
    END IF;
    IF EXISTS (
      SELECT 1
        FROM payment_submissions p
        JOIN bills o ON o.id = p.bill_id
       WHERE p.venue_id = b.venue_id
         AND (p.utr = v_utr OR p.verified_utr = v_utr)
         AND o.root_bill_id <> b.root_bill_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'code', 'utr_in_use');
    END IF;
  END IF;

  SELECT name INTO v_actor_name FROM users WHERE id = p_actor_id;
  SELECT name INTO v_venue_name FROM venues WHERE id = b.venue_id;
  SELECT array_agg(f.sha256 ORDER BY f.created_at, f.id) INTO v_shas
    FROM submission_files f WHERE f.submission_id = s.id;

  -- The submission first: the bill guard looks for it.
  BEGIN
    UPDATE payment_submissions
       SET status = 'accepted', decided_at = now(), decided_by = p_actor_id,
           amount_received_paise = p_amount_received_paise, verified_utr = v_utr
     WHERE id = s.id;
    UPDATE bills SET status = 'accepted', accepted_at = now(), accepted_by = p_actor_id WHERE id = b.id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'idx_payment_submissions_verified_utr_per_venue' THEN
      RETURN jsonb_build_object('success', false, 'code', 'utr_in_use');
    END IF;
    RAISE;
  END;

  -- utr is what the comedian gave; reference is the owner's own UTR.
  INSERT INTO billing_events (
    action, bill_id, bill_number, from_status, to_status, amount_paise,
    comedian_id, comedian_name, venue_id, venue_name, venue_owner_id,
    actor_id, actor_role, actor_name, reference, payment_id, mode,
    utr, payee_upi, revision, file_sha256, batch_id
  ) VALUES (
    'payment_accepted', b.id, b.bill_number, b.status::text, 'accepted', b.amount_due_paise,
    b.comedian_id, b.comedian_name, b.venue_id, v_venue_name, b.venue_owner_id,
    p_actor_id, 'owner', v_actor_name, v_utr, s.id, b.mode,
    s.utr, b.payee_upi_snapshot, b.revision, v_shas, b.batch_id
  );

  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  VALUES (b.comedian_id, 'payment_accepted', 'Payment accepted by ' || b.venue_name,
          'Your payment of ₹' || to_char(b.amount_due_paise / 100.0, 'FM99999990.00')
            || ' for bill ' || b.bill_number || ' was accepted.',
          '/payments', b.id, 'payment_accepted:' || s.id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'replayed', false, 'status', 'accepted');
END;
$$;

CREATE OR REPLACE FUNCTION billing_reject_payment(
  p_bill_id uuid, p_submission_id uuid, p_actor_id uuid, p_reason text,
  p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
  s payment_submissions%ROWTYPE;
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\r\n');
  v_actor_name text;
  v_venue_name text;
  v_shas text[];
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR p_actor_id IS NULL OR b.venue_owner_id <> p_actor_id OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;

  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;

  SELECT * INTO s FROM payment_submissions WHERE id = p_submission_id AND bill_id = b.id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF s.status = 'rejected' THEN
    RETURN jsonb_build_object('success', true, 'replayed', true, 'status', b.status);
  END IF;

  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status <> 'submitted'
     OR s.status <> 'pending'
     OR s.revision <> b.revision THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;

  IF char_length(v_reason) < 5 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;

  SELECT name INTO v_actor_name FROM users WHERE id = p_actor_id;
  SELECT name INTO v_venue_name FROM venues WHERE id = b.venue_id;
  SELECT array_agg(f.sha256 ORDER BY f.created_at, f.id) INTO v_shas
    FROM submission_files f WHERE f.submission_id = s.id;

  UPDATE payment_submissions
     SET status = 'rejected', decided_at = now(), decided_by = p_actor_id, decision_reason = v_reason
   WHERE id = s.id;

  INSERT INTO bill_messages (bill_id, root_bill_id, revision, submission_id, author_id, author_role, kind, body, created_at)
  VALUES (b.id, b.root_bill_id, b.revision, s.id, p_actor_id, 'owner', 'reject_reason', v_reason, now());

  UPDATE bills SET status = 'rejected', reject_count = reject_count + 1 WHERE id = b.id;

  INSERT INTO billing_events (
    action, bill_id, bill_number, from_status, to_status, amount_paise,
    comedian_id, comedian_name, venue_id, venue_name, venue_owner_id,
    actor_id, actor_role, actor_name, reason, payment_id, mode,
    utr, payee_upi, revision, file_sha256, batch_id
  ) VALUES (
    'payment_rejected', b.id, b.bill_number, b.status::text, 'rejected', b.amount_due_paise,
    b.comedian_id, b.comedian_name, b.venue_id, v_venue_name, b.venue_owner_id,
    p_actor_id, 'owner', v_actor_name, v_reason, s.id, b.mode,
    s.utr, b.payee_upi_snapshot, b.revision, v_shas, b.batch_id
  );

  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  VALUES (b.comedian_id, 'payment_rejected', 'Payment not accepted by ' || b.venue_name,
          'Your proof of payment for bill ' || b.bill_number
            || ' was not accepted. Open the bill to see the reason.',
          '/payments', b.id, 'payment_rejected:' || s.id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'replayed', false, 'status', 'rejected');
END;
$$;

REVOKE ALL ON FUNCTION billing_accept_payment(uuid, uuid, uuid, integer, text, boolean, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_accept_payment(uuid, uuid, uuid, integer, text, boolean, text, integer)
  TO service_role;
REVOKE ALL ON FUNCTION billing_reject_payment(uuid, uuid, uuid, text, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_reject_payment(uuid, uuid, uuid, text, text, integer)
  TO service_role;

-- Abort the whole migration if either is reachable by anon or authenticated, or
-- not by service_role.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'billing_accept_payment(uuid,uuid,uuid,integer,text,boolean,text,integer)'::regprocedure,
    'billing_reject_payment(uuid,uuid,uuid,text,text,integer)'::regprocedure
  ] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION '034: % has the wrong privileges', f;
    END IF;
  END LOOP;
END $$;

COMMIT;

-- ---------------------------------------------------------------------------
-- Read-only check to run afterwards (expect: functions 2, anon_can false,
-- authenticated_can false, service_can true):
--   select
--     count(*) as functions,
--     bool_or(has_function_privilege('anon', p.oid, 'EXECUTE')) as anon_can,
--     bool_or(has_function_privilege('authenticated', p.oid, 'EXECUTE')) as authenticated_can,
--     bool_and(has_function_privilege('service_role', p.oid, 'EXECUTE')) as service_can
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname in ('billing_accept_payment', 'billing_reject_payment');
-- ---------------------------------------------------------------------------
