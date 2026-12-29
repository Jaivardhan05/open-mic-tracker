-- 040: the venue's payment QR image.
--
-- * venue_payment_qrs: one row per uploaded image (the files live in a private
--   Storage bucket). One current row per venue; old rows stay because bills
--   point at them.
-- * bills.payee_qr_id: the QR that was current when the bill was sent.
--   A revision keeps the original bill's QR, like the rest of the payee details.
-- * Changing the UPI ID removes the current QR.
-- * An admin can remove a venue's QR (never upload one); that also hides it on
--   bills already sent.
-- Only the service role can reach any of it.
--
-- Result codes: not_found, not_approved, no_qr, state_changed, invalid_reason.

BEGIN;

CREATE TABLE IF NOT EXISTS venue_payment_qrs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
  storage_path text NOT NULL UNIQUE,
  -- The UPI ID the server read from the image and matched at upload.
  upi_id text NOT NULL,
  uploaded_by uuid NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  -- No longer the current one. Bills that already point at it still show it.
  removed_at timestamptz,
  -- Removed by an admin: not shown anywhere again.
  blocked_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS venue_payment_qrs_one_current
  ON venue_payment_qrs (venue_id) WHERE removed_at IS NULL;

ALTER TABLE venue_payment_qrs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON venue_payment_qrs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON venue_payment_qrs TO service_role;

-- No foreign key: clearing it on delete would be a write to a frozen bill.
ALTER TABLE bills ADD COLUMN IF NOT EXISTS payee_qr_id uuid;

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
  'account_deactivated', 'venue_billing_changed',
  'dues_policy_changed', 'dues_exception_granted', 'dues_exception_revoked',
  'account_reactivated', 'dues_override_added', 'dues_override_removed',
  'payee_qr_uploaded', 'payee_qr_removed'
));

-- ---------------------------------------------------------------------------
-- The bill keeps the QR it was sent with
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION payment_qr_bill_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.payee_qr_id := NULL;
    RETURN NEW;
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'sent' THEN
    IF NEW.supersedes_bill_id IS NOT NULL THEN
      SELECT payee_qr_id INTO NEW.payee_qr_id FROM bills WHERE id = NEW.supersedes_bill_id;
    ELSE
      NEW.payee_qr_id := (
        SELECT q.id FROM venue_payment_qrs q
         WHERE q.venue_id = NEW.venue_id AND q.removed_at IS NULL AND q.blocked_at IS NULL
           AND lower(q.upi_id) = lower(NEW.payee_upi_snapshot));
    END IF;
  ELSIF NEW.payee_qr_id IS DISTINCT FROM OLD.payee_qr_id THEN
    RAISE EXCEPTION 'The payment QR of a bill is set only when it is sent (%).', OLD.bill_number;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bills_payment_qr ON bills;
CREATE TRIGGER trg_bills_payment_qr BEFORE INSERT OR UPDATE ON bills
  FOR EACH ROW EXECUTE FUNCTION payment_qr_bill_snapshot();

-- ---------------------------------------------------------------------------
-- A different UPI ID removes the current QR
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION payment_qr_upi_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  UPDATE venue_payment_qrs SET removed_at = now()
   WHERE venue_id = NEW.venue_id AND removed_at IS NULL
     AND lower(upi_id) IS DISTINCT FROM lower(NEW.payee_upi_id)
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    PERFORM billing_int_event('payee_qr_removed', NEW.updated_by,
      CASE WHEN NEW.updated_by IS NULL THEN 'system' ELSE 'owner' END, NEW.venue_id,
      NULL, NULL, NULL, NULL, 'upi_changed', NULL, NULL, NULL, v_id::text, NEW.payee_upi_id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_qr_upi_changed ON venue_billing_settings;
CREATE TRIGGER trg_payment_qr_upi_changed AFTER UPDATE OF payee_upi_id ON venue_billing_settings
  FOR EACH ROW WHEN (OLD.payee_upi_id IS DISTINCT FROM NEW.payee_upi_id)
  EXECUTE FUNCTION payment_qr_upi_changed();

-- ---------------------------------------------------------------------------
-- Upload, owner removal, admin removal
-- ---------------------------------------------------------------------------

-- p_upi is the ID the server read from the image. It must still be the saved one.
CREATE OR REPLACE FUNCTION payment_qr_set(p_venue_id uuid, p_actor_id uuid, p_path text, p_upi text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_saved text;
  v_id uuid;
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  SELECT payee_upi_id INTO v_saved FROM venue_billing_settings WHERE venue_id = p_venue_id;
  IF v_saved IS NULL OR lower(v_saved) IS DISTINCT FROM lower(p_upi) THEN
    RETURN jsonb_build_object('success', false, 'code', 'state_changed');
  END IF;

  UPDATE venue_payment_qrs SET removed_at = now() WHERE venue_id = p_venue_id AND removed_at IS NULL;
  INSERT INTO venue_payment_qrs (venue_id, storage_path, upi_id, uploaded_by)
  VALUES (p_venue_id, p_path, v_saved, p_actor_id)
  RETURNING id INTO v_id;

  PERFORM billing_int_event('payee_qr_uploaded', p_actor_id, 'owner', p_venue_id,
    NULL, NULL, NULL, NULL, NULL, true, NULL, NULL, v_id::text, v_saved);
  RETURN jsonb_build_object('success', true, 'id', v_id);
END;
$$;

CREATE OR REPLACE FUNCTION payment_qr_remove(p_venue_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_upi text;
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  UPDATE venue_payment_qrs SET removed_at = now()
   WHERE venue_id = p_venue_id AND removed_at IS NULL
  RETURNING id, upi_id INTO v_id, v_upi;
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'no_qr');
  END IF;
  PERFORM billing_int_event('payee_qr_removed', p_actor_id, 'owner', p_venue_id,
    NULL, NULL, NULL, NULL, 'owner', NULL, NULL, NULL, v_id::text, v_upi);
  RETURN jsonb_build_object('success', true);
END;
$$;

-- Blocks every QR the venue has had, so sent bills stop showing it too.
CREATE OR REPLACE FUNCTION payment_qr_admin_remove(p_venue_id uuid, p_admin_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v venues%ROWTYPE;
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\r\n');
  v_count integer;
BEGIN
  SELECT * INTO v FROM venues WHERE id = p_venue_id;
  IF NOT FOUND OR NOT billing_int_is_admin(p_admin_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF char_length(v_reason) NOT BETWEEN 3 AND 300 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;
  PERFORM billing_int_lock(p_venue_id);

  UPDATE venue_payment_qrs SET blocked_at = now(), removed_at = COALESCE(removed_at, now())
   WHERE venue_id = p_venue_id AND blocked_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN
    RETURN jsonb_build_object('success', false, 'code', 'no_qr');
  END IF;

  PERFORM billing_int_event('payee_qr_removed', p_admin_id, 'admin', p_venue_id,
    NULL, NULL, NULL, NULL, v_reason, NULL, NULL, NULL, NULL, NULL);
  INSERT INTO notifications (user_id, kind, title, body, link, dedupe_key)
  VALUES (v.owner_id, 'payment_qr_removed', 'Payment QR removed at ' || v.name,
          'An admin removed your payment QR. Reason: ' || v_reason,
          '/home', 'payment_qr_removed:' || p_venue_id::text || ':' || extract(epoch FROM now())::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;
  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION payment_qr_bill_snapshot() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION payment_qr_upi_changed() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION payment_qr_set(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION payment_qr_remove(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION payment_qr_admin_remove(uuid, uuid, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION payment_qr_bill_snapshot() TO service_role;
GRANT EXECUTE ON FUNCTION payment_qr_upi_changed() TO service_role;
GRANT EXECUTE ON FUNCTION payment_qr_set(uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION payment_qr_remove(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION payment_qr_admin_remove(uuid, uuid, text) TO service_role;

-- Abort if any is reachable by anon or authenticated, or not by service_role.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'payment_qr_bill_snapshot()'::regprocedure,
    'payment_qr_upi_changed()'::regprocedure,
    'payment_qr_set(uuid,uuid,text,text)'::regprocedure,
    'payment_qr_remove(uuid,uuid)'::regprocedure,
    'payment_qr_admin_remove(uuid,uuid,text)'::regprocedure
  ] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION '040: % has the wrong privileges', f;
    END IF;
  END LOOP;
  IF has_table_privilege('anon', 'venue_payment_qrs', 'SELECT')
     OR has_table_privilege('authenticated', 'venue_payment_qrs', 'SELECT') THEN
    RAISE EXCEPTION '040: venue_payment_qrs is readable from the browser';
  END IF;
END $$;

COMMIT;

-- Check: expect bill_column 1, browser_can_read false, api_can_set true, triggers 2.
SELECT
  (SELECT count(*) FROM information_schema.columns WHERE table_name = 'bills' AND column_name = 'payee_qr_id') AS bill_column,
  has_table_privilege('authenticated', 'public.venue_payment_qrs', 'SELECT') AS browser_can_read,
  has_function_privilege('service_role', 'public.payment_qr_set(uuid,uuid,text,text)', 'EXECUTE') AS api_can_set,
  (SELECT count(*) FROM pg_trigger WHERE tgname IN ('trg_bills_payment_qr', 'trg_payment_qr_upi_changed')) AS triggers;
