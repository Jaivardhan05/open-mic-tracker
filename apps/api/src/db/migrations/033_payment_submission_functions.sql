-- Migration 033: payment submission (Step 5 of the manual-UPI payments work).
-- Apply manually in the Supabase SQL editor after 032. Safe to re-run (CREATE OR REPLACE).
--
-- Adds one function only: no table, column, index, trigger or setting changes.
--
--   billing_submit_payment   the comedian submits proof of payment for one bill
--
-- It is called by the API with the service role, AFTER the API has checked the
-- caller, re-encoded the images and uploaded them. The signed-in user's id is
-- passed in and CHECKED HERE against bills.comedian_id. The API also chooses the
-- submission id, because the storage paths contain it.
--
-- p_files is a JSON array of
--   {storage_path, sha256, phash, mime, byte_size, width, height}
--
-- Returns jsonb: {success: true, submission_id, replayed} or {success: false, code}.
-- A repeated request (same idempotency key, same bill) returns the first
-- submission with replayed = true and changes nothing.
-- Codes: not_found (also for "not yours" and drafts), bad_request,
-- idempotency_conflict, state_changed, submission_pending, daily_limit,
-- invalid_utr, utr_required, utr_in_use, bad_files.
--
-- A refusal changes nothing. The duplicate flag is for the venue owner and the
-- admin; it is not returned.

BEGIN;

CREATE OR REPLACE FUNCTION billing_submit_payment(
  p_bill_id uuid, p_actor_id uuid, p_submission_id uuid, p_utr text,
  p_idempotency_key uuid, p_files jsonb,
  p_expected_status text, p_expected_revision integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- Two images are "similar" when their 64-bit perceptual hashes differ in this
  -- many bits or fewer. A warning only; it never blocks.
  c_similar_bits constant integer := 6;
  b bills%ROWTYPE;
  prior payment_submissions%ROWTYPE;
  g billing_settings%ROWTYPE;
  v_utr text := NULLIF(btrim(COALESCE(p_utr, '')), '');
  v_prefix text;
  v_count integer;
  v_today date;
  v_flag text;
  v_attempt integer;
  v_shas text[];
  v_actor_name text;
  v_venue_name text;
  v_constraint text;
BEGIN
  SELECT * INTO b FROM bills WHERE id = p_bill_id;
  IF NOT FOUND OR p_actor_id IS NULL OR b.comedian_id <> p_actor_id OR b.status IN ('draft', 'void') THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF p_submission_id IS NULL OR p_idempotency_key IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_request');
  END IF;

  -- One billing write per venue at a time: this serialises the UTR check, the
  -- daily cap and the duplicate comparison within the venue.
  PERFORM billing_int_lock(b.venue_id);
  SELECT * INTO b FROM bills WHERE id = p_bill_id FOR UPDATE;

  -- A repeat of a request that already went through (checked before the status,
  -- because the first one moved the bill to 'submitted').
  SELECT * INTO prior FROM payment_submissions WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF prior.bill_id = b.id AND prior.comedian_id = p_actor_id THEN
      RETURN jsonb_build_object('success', true, 'replayed', true, 'submission_id', prior.id);
    END IF;
    RETURN jsonb_build_object('success', false, 'code', 'idempotency_conflict');
  END IF;

  IF b.status::text IS DISTINCT FROM p_expected_status
     OR b.revision IS DISTINCT FROM p_expected_revision
     OR b.status NOT IN ('sent', 'rejected') THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed',
                              'status', b.status, 'revision', b.revision);
  END IF;
  IF EXISTS (SELECT 1 FROM payment_submissions s WHERE s.bill_id = b.id AND s.status = 'pending') THEN
    RETURN jsonb_build_object('success', false, 'code', 'submission_pending');
  END IF;

  SELECT * INTO g FROM billing_settings LIMIT 1;
  v_today := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  SELECT count(*) INTO v_count
    FROM payment_submissions s
   WHERE s.bill_id = b.id AND (s.submitted_at AT TIME ZONE 'Asia/Kolkata')::date = v_today;
  IF v_count >= g.submissions_per_bill_per_day THEN
    RETURN jsonb_build_object('success', false, 'code', 'daily_limit');
  END IF;

  -- UTR. The bill's own snapshot decides whether it is compulsory.
  IF v_utr IS NULL THEN
    IF b.utr_required_snapshot THEN
      RETURN jsonb_build_object('success', false, 'code', 'utr_required');
    END IF;
  ELSE
    IF v_utr !~ '^[0-9]{12}$' THEN
      RETURN jsonb_build_object('success', false, 'code', 'invalid_utr');
    END IF;
    -- Used once per venue, whatever became of that submission. The same bill
    -- (including its revisions) may offer it again after a rejection.
    IF EXISTS (
      SELECT 1
        FROM payment_submissions s
        JOIN bills o ON o.id = s.bill_id
       WHERE s.venue_id = b.venue_id
         AND (s.utr = v_utr OR s.verified_utr = v_utr)
         AND o.root_bill_id <> b.root_bill_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'code', 'utr_in_use');
    END IF;
  END IF;

  -- Files. Every value comes from the API, and is checked again here.
  IF p_files IS NULL OR jsonb_typeof(p_files) <> 'array' THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_files');
  END IF;
  v_count := jsonb_array_length(p_files);
  IF v_count < 1 OR v_count > g.max_files_per_submission THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_files');
  END IF;
  v_prefix := b.venue_id::text || '/' || b.id::text || '/' || p_submission_id::text || '/';
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_files) AS e(f)
     WHERE NOT COALESCE(
             jsonb_typeof(f) = 'object'
             AND left(f ->> 'storage_path', length(v_prefix)) = v_prefix
             AND substr(f ->> 'storage_path', length(v_prefix) + 1) ~ '^[0-9a-f-]{36}\.jpg$'
             AND f ->> 'sha256' ~ '^[0-9a-f]{64}$'
             AND f ->> 'phash' ~ '^[0-9a-f]{16}$'
             AND f ->> 'mime' = 'image/jpeg'
             AND CASE WHEN f ->> 'byte_size' ~ '^[0-9]{1,9}$'
                      THEN (f ->> 'byte_size')::integer BETWEEN 1 AND g.max_file_bytes ELSE false END
             AND CASE WHEN f ->> 'width' ~ '^[0-9]{1,5}$' THEN (f ->> 'width')::integer > 0 ELSE false END
             AND CASE WHEN f ->> 'height' ~ '^[0-9]{1,5}$' THEN (f ->> 'height')::integer > 0 ELSE false END,
           false)
  ) OR (SELECT count(DISTINCT f ->> 'storage_path') FROM jsonb_array_elements(p_files) AS e(f)) <> v_count
  THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_files');
  END IF;
  SELECT array_agg(f ->> 'sha256') INTO v_shas FROM jsonb_array_elements(p_files) AS e(f);

  -- Duplicate flag, strongest match first, against files submitted before.
  SELECT CASE
           WHEN bool_or(o.root_bill_id = b.root_bill_id) THEN 'same_bill_earlier'
           WHEN bool_or(s.venue_id = b.venue_id) THEN 'same_venue_other_bill'
           WHEN count(*) > 0 THEN 'other_venue'
         END
    INTO v_flag
    FROM submission_files sf
    JOIN payment_submissions s ON s.id = sf.submission_id
    JOIN bills o ON o.id = s.bill_id
   WHERE sf.sha256 = ANY (v_shas);
  IF v_flag IS NULL AND EXISTS (
    SELECT 1
      FROM submission_files sf
      CROSS JOIN jsonb_array_elements(p_files) AS e(f)
     WHERE sf.phash ~ '^[0-9a-f]{16}$'
       AND length(replace(
             (('x' || sf.phash)::bit(64) # ('x' || (e.f ->> 'phash'))::bit(64))::text,
             '0', '')) <= c_similar_bits
  ) THEN
    v_flag := 'similar_image';
  END IF;
  v_flag := COALESCE(v_flag, 'none');

  SELECT COALESCE(max(attempt_no), 0) + 1 INTO v_attempt FROM payment_submissions WHERE bill_id = b.id;
  SELECT name INTO v_actor_name FROM users WHERE id = p_actor_id;
  SELECT name INTO v_venue_name FROM venues WHERE id = b.venue_id;

  -- The writes. A unique index is the last line if anything slipped past the
  -- checks above; the block undoes all of them together.
  BEGIN
    INSERT INTO payment_submissions (id, bill_id, comedian_id, venue_id, venue_owner_id, revision, attempt_no,
                                     amount_paise, utr, file_dup_flag, submitted_at, idempotency_key)
    VALUES (p_submission_id, b.id, b.comedian_id, b.venue_id, b.venue_owner_id, b.revision, v_attempt,
            b.amount_due_paise, v_utr, v_flag, now(), p_idempotency_key);

    INSERT INTO submission_files (submission_id, storage_path, sha256, phash, mime, byte_size, width, height, created_at)
    SELECT p_submission_id, f ->> 'storage_path', f ->> 'sha256', f ->> 'phash', f ->> 'mime',
           (f ->> 'byte_size')::integer, (f ->> 'width')::integer, (f ->> 'height')::integer, now()
      FROM jsonb_array_elements(p_files) AS e(f);

    UPDATE bills SET status = 'submitted' WHERE id = b.id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    RETURN jsonb_build_object('success', false, 'code', CASE
      WHEN v_constraint = 'idx_payment_submissions_utr_per_venue' THEN 'utr_in_use'
      WHEN v_constraint = 'idx_payment_submissions_one_pending' THEN 'submission_pending'
      WHEN v_constraint LIKE '%idempotency_key%' THEN 'idempotency_conflict'
      ELSE 'bad_request' END);
  END;

  INSERT INTO billing_events (
    action, bill_id, bill_number, from_status, to_status, amount_paise,
    comedian_id, comedian_name, venue_id, venue_name, venue_owner_id,
    actor_id, actor_role, actor_name, payment_id, mode,
    utr, payee_upi, revision, file_sha256, batch_id
  ) VALUES (
    'payment_submitted', b.id, b.bill_number, b.status::text, 'submitted', b.amount_due_paise,
    b.comedian_id, b.comedian_name, b.venue_id, v_venue_name, b.venue_owner_id,
    p_actor_id, 'comedian', v_actor_name, p_submission_id, b.mode,
    v_utr, b.payee_upi_snapshot, b.revision, v_shas, b.batch_id
  );

  INSERT INTO notifications (user_id, kind, title, body, link, bill_id, dedupe_key)
  VALUES (b.venue_owner_id, 'payment_submitted', 'Payment submitted by ' || b.comedian_name,
          'Proof of payment of ₹' || to_char(b.amount_due_paise / 100.0, 'FM99999990.00')
            || ' for bill ' || b.bill_number || ' is waiting for your check.',
          '/home', b.id, 'payment_submitted:' || p_submission_id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;

  RETURN jsonb_build_object('success', true, 'replayed', false, 'submission_id', p_submission_id);
END;
$$;

REVOKE ALL ON FUNCTION billing_submit_payment(uuid, uuid, uuid, text, uuid, jsonb, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_submit_payment(uuid, uuid, uuid, text, uuid, jsonb, text, integer)
  TO service_role;

-- Abort the whole migration if it is reachable by anon or authenticated, or not
-- by service_role.
DO $$
DECLARE
  f regprocedure := 'billing_submit_payment(uuid,uuid,uuid,text,uuid,jsonb,text,integer)'::regprocedure;
BEGIN
  IF has_function_privilege('anon', f, 'EXECUTE')
     OR has_function_privilege('authenticated', f, 'EXECUTE')
     OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
    RAISE EXCEPTION '033: % has the wrong privileges', f;
  END IF;
END $$;

COMMIT;

-- ---------------------------------------------------------------------------
-- Read-only check to run afterwards (expect: functions 1, anon_can false,
-- authenticated_can false, service_can true):
--   select
--     count(*) as functions,
--     bool_or(has_function_privilege('anon', p.oid, 'EXECUTE')) as anon_can,
--     bool_or(has_function_privilege('authenticated', p.oid, 'EXECUTE')) as authenticated_can,
--     bool_and(has_function_privilege('service_role', p.oid, 'EXECUTE')) as service_can
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname = 'billing_submit_payment';
-- ---------------------------------------------------------------------------
