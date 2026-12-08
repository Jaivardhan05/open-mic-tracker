-- 036: the dues block.
-- Run by hand in the Supabase SQL editor, after 035. Safe to run again.
-- Additive: new functions, one trigger, three new audit actions, and
-- apply_to_spot (007) and accept_spot_request (029) copied with one block each.
-- No table or column changes.
--
-- A comedian is blocked at a venue only when ALL of these hold:
--   * billing is on globally and for the venue;
--   * the venue's dues block is on (admin override, else the owner's choice,
--     else the global default);
--   * they have no live exception at the venue;
--   * a bill of theirs at this venue is 'sent' or 'rejected', overdue and not
--     escalated. A rejected bill is overdue only from the later of its due date
--     and revision_grace_days after the rejection.
-- Bills of another account with the same normalised email count too, unless
-- either account is in dues_identity_overrides. Nothing about that other
-- account is returned.
--
-- Accepted spots are never touched, and cancelling is never blocked. Writes
-- with no request JWT claims (the SQL editor) are exempt, as in 020.
--
-- Result codes: not_found, bad_value, locked, invalid_reason, invalid_date.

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
  'account_deactivated', 'venue_billing_changed',
  'dues_policy_changed', 'dues_exception_granted', 'dues_exception_revoked'
));

-- ---------------------------------------------------------------------------
-- The one definition of "owed" and "blocked"
-- ---------------------------------------------------------------------------

-- Overdue, unescalated bills at a venue that count against a comedian.
-- own = false marks a bill of another account with the same email key.
CREATE OR REPLACE FUNCTION billing_int_owed_bills(p_venue_id uuid, p_comedian_id uuid)
RETURNS TABLE (bill_id uuid, bill_number text, amount_paise integer, due_at timestamptz, own boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH people AS (
    SELECT p_comedian_id AS id
    UNION
    SELECT o.id
      FROM users me
      JOIN users o ON o.email_normalized = me.email_normalized AND o.id <> me.id
     WHERE me.id = p_comedian_id
       AND NOT EXISTS (SELECT 1 FROM dues_identity_overrides x WHERE x.user_id IN (me.id, o.id))
  )
  SELECT b.id, b.bill_number::text, b.amount_due_paise, b.due_at, b.comedian_id = p_comedian_id
    FROM bills b
   WHERE b.venue_id = p_venue_id
     AND b.comedian_id IN (SELECT p.id FROM people p)
     AND b.status IN ('sent', 'rejected')
     AND b.due_at < now()
     AND (b.status <> 'rejected'
          OR b.status_changed_at + make_interval(days =>
               (SELECT revision_grace_days FROM billing_settings LIMIT 1)::integer) < now())
     AND cardinality(billing_int_escalation_reasons(b.id)) = 0
   ORDER BY b.due_at, b.id;
$$;

CREATE OR REPLACE FUNCTION billing_int_dues_policy(p_venue_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(s.dues_policy_admin_override, s.dues_policy, g.dues_policy_default)
    FROM billing_settings g
    LEFT JOIN venue_billing_settings s ON s.venue_id = p_venue_id
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION billing_int_has_exception(p_venue_id uuid, p_comedian_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM billing_exceptions e
     WHERE e.venue_id = p_venue_id AND e.comedian_id = p_comedian_id
       AND e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > now()));
$$;

-- What a comedian may be told. Only their own bills are listed.
CREATE OR REPLACE FUNCTION billing_dues_status(p_venue_id uuid, p_comedian_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_any boolean;
  v_bills jsonb;
  v_amount bigint;
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM billing_settings g
         JOIN venue_billing_settings s ON s.venue_id = p_venue_id
        WHERE g.billing_enabled AND s.enabled)
     OR billing_int_dues_policy(p_venue_id) <> 'strict'
     OR billing_int_has_exception(p_venue_id, p_comedian_id) THEN
    RETURN jsonb_build_object('blocked', false);
  END IF;

  SELECT count(*) > 0,
         COALESCE(jsonb_agg(jsonb_build_object('bill_id', o.bill_id, 'bill_number', o.bill_number,
           'amount_paise', o.amount_paise, 'due_at', o.due_at) ORDER BY o.due_at, o.bill_id)
           FILTER (WHERE o.own), '[]'::jsonb),
         COALESCE(sum(o.amount_paise) FILTER (WHERE o.own), 0)
    INTO v_any, v_bills, v_amount
    FROM billing_int_owed_bills(p_venue_id, p_comedian_id) o;

  IF NOT v_any THEN
    RETURN jsonb_build_object('blocked', false);
  END IF;
  RETURN jsonb_build_object('blocked', true, 'linked_only', jsonb_array_length(v_bills) = 0,
                            'amount_due_paise', v_amount, 'bills', v_bills);
END;
$$;

-- The same, found from a spot's owner. NULL = not blocked.
CREATE OR REPLACE FUNCTION billing_int_dues_for_owner(p_owner_id uuid, p_comedian_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT d.r
    FROM venues v
    CROSS JOIN LATERAL (SELECT billing_dues_status(v.id, p_comedian_id) AS r) d
   WHERE v.owner_id = p_owner_id AND (d.r ->> 'blocked')::boolean
   ORDER BY v.id
   LIMIT 1;
$$;

-- ---------------------------------------------------------------------------
-- Backstop trigger: every write path, whatever function is used
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION spot_requests_dues_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
BEGIN
  IF COALESCE(current_setting('request.jwt.claims', true), '') = '' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NOT (NEW.status = 'accepted' AND OLD.status IS DISTINCT FROM 'accepted') THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT venue_producer_id INTO v_owner FROM spots WHERE id = NEW.spot_id;
  IF billing_int_dues_for_owner(v_owner, NEW.comedian_id) IS NOT NULL THEN
    RAISE EXCEPTION 'There are overdue dues at this venue' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Named to run after the venue operating gate (triggers run in name order).
DROP TRIGGER IF EXISTS trg_spot_requests_overdue_gate ON spot_requests;
CREATE TRIGGER trg_spot_requests_overdue_gate
  BEFORE INSERT OR UPDATE ON spot_requests
  FOR EACH ROW EXECUTE FUNCTION spot_requests_dues_gate();

-- ---------------------------------------------------------------------------
-- The switch: owner's choice and admin override
-- ---------------------------------------------------------------------------

-- Owner of the venue or an admin. Lists who currently owes, whether or not the
-- block is on, so the screen can say how many a switch would block.
CREATE OR REPLACE FUNCTION billing_dues_overview(p_venue_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s venue_billing_settings%ROWTYPE;
  v_people jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM venues WHERE id = p_venue_id)
     OR NOT (billing_int_owns(p_venue_id, p_actor_id) OR billing_int_is_admin(p_actor_id)) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  SELECT * INTO s FROM venue_billing_settings WHERE venue_id = p_venue_id;

  -- Everyone with an owed bill here, plus everyone holding a live exception.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'comedian_id', u.id, 'comedian_name', u.name,
           'bills', o.n, 'amount_due_paise', o.total,
           'exception', CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(
              'reason', e.reason, 'expires_at', e.expires_at,
              'by_admin', billing_int_is_admin(e.created_by)) END) ORDER BY u.name, u.id), '[]'::jsonb)
    INTO v_people
    FROM users u
    CROSS JOIN LATERAL (
      SELECT count(*) AS n, COALESCE(sum(x.amount_paise), 0) AS total
        FROM billing_int_owed_bills(p_venue_id, u.id) x WHERE x.own
    ) o
    LEFT JOIN billing_exceptions e
      ON e.venue_id = p_venue_id AND e.comedian_id = u.id
     AND e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > now())
   WHERE u.id IN (SELECT b.comedian_id FROM bills b WHERE b.venue_id = p_venue_id
                  UNION
                  SELECT x.comedian_id FROM billing_exceptions x WHERE x.venue_id = p_venue_id)
     AND (o.n > 0 OR e.id IS NOT NULL);

  RETURN jsonb_build_object('success', true,
    'owner_choice', s.dues_policy, 'admin_override', s.dues_policy_admin_override,
    'effective', billing_int_dues_policy(p_venue_id), 'people', v_people);
END;
$$;

CREATE OR REPLACE FUNCTION billing_set_dues_policy(p_venue_id uuid, p_actor_id uuid, p_policy text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s venue_billing_settings%ROWTYPE;
BEGIN
  IF NOT billing_int_owns(p_venue_id, p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF p_policy IS NULL OR p_policy NOT IN ('strict', 'lenient') THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_value');
  END IF;
  PERFORM billing_int_lock(p_venue_id);
  SELECT * INTO s FROM venue_billing_settings WHERE venue_id = p_venue_id;
  IF s.dues_policy_admin_override IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'locked');
  END IF;
  IF s.dues_policy IS DISTINCT FROM p_policy THEN
    INSERT INTO venue_billing_settings (venue_id, dues_policy, updated_by)
    VALUES (p_venue_id, p_policy, p_actor_id)
    ON CONFLICT (venue_id) DO UPDATE
       SET dues_policy = EXCLUDED.dues_policy, updated_by = p_actor_id, updated_at = now();
    PERFORM billing_int_event('dues_policy_changed', p_actor_id, 'owner', p_venue_id, NULL, NULL, NULL, NULL,
      p_policy, NULL, NULL, NULL, NULL, NULL);
  END IF;
  RETURN jsonb_build_object('success', true, 'effective', billing_int_dues_policy(p_venue_id));
END;
$$;

-- p_policy NULL removes the override.
CREATE OR REPLACE FUNCTION billing_admin_set_dues_override(p_venue_id uuid, p_admin_id uuid, p_policy text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prev text;
BEGIN
  IF NOT billing_int_is_admin(p_admin_id) OR NOT EXISTS (SELECT 1 FROM venues WHERE id = p_venue_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF p_policy IS NOT NULL AND p_policy NOT IN ('strict', 'lenient') THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_value');
  END IF;
  PERFORM billing_int_lock(p_venue_id);
  SELECT dues_policy_admin_override INTO v_prev FROM venue_billing_settings WHERE venue_id = p_venue_id;
  IF v_prev IS DISTINCT FROM p_policy THEN
    INSERT INTO venue_billing_settings (venue_id, dues_policy_admin_override, updated_by)
    VALUES (p_venue_id, p_policy, p_admin_id)
    ON CONFLICT (venue_id) DO UPDATE
       SET dues_policy_admin_override = EXCLUDED.dues_policy_admin_override,
           updated_by = p_admin_id, updated_at = now();
    PERFORM billing_int_event('dues_policy_changed', p_admin_id, 'admin', p_venue_id, NULL, NULL, NULL, NULL,
      COALESCE(p_policy, 'override removed'), NULL, NULL, NULL, NULL, NULL);
  END IF;
  RETURN jsonb_build_object('success', true, 'effective', billing_int_dues_policy(p_venue_id));
END;
$$;

-- ---------------------------------------------------------------------------
-- Exceptions: "allow this comedian despite dues"
-- ---------------------------------------------------------------------------

-- Replaces any earlier exception of the pair. An owner cannot replace or remove
-- one the admin gave. The comedian must have a bill or a request at the venue.
CREATE OR REPLACE FUNCTION billing_grant_exception(
  p_venue_id uuid, p_comedian_id uuid, p_actor_id uuid, p_reason text, p_expires_at timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v venues%ROWTYPE;
  v_admin boolean := billing_int_is_admin(p_actor_id);
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_id uuid;
BEGIN
  SELECT * INTO v FROM venues WHERE id = p_venue_id;
  IF NOT FOUND OR NOT (v_admin OR billing_int_owns(p_venue_id, p_actor_id))
     OR NOT EXISTS (
       SELECT 1 FROM bills b WHERE b.venue_id = p_venue_id AND b.comedian_id = p_comedian_id
       UNION ALL
       SELECT 1 FROM spot_requests r JOIN spots sp ON sp.id = r.spot_id
        WHERE sp.venue_producer_id = v.owner_id AND r.comedian_id = p_comedian_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF char_length(v_reason) < 5 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;
  IF p_expires_at IS NOT NULL AND p_expires_at <= now() THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_date');
  END IF;
  PERFORM billing_int_lock(p_venue_id);
  IF NOT v_admin AND EXISTS (
       SELECT 1 FROM billing_exceptions e
        WHERE e.venue_id = p_venue_id AND e.comedian_id = p_comedian_id AND e.revoked_at IS NULL
          AND (e.expires_at IS NULL OR e.expires_at > now()) AND billing_int_is_admin(e.created_by)) THEN
    RETURN jsonb_build_object('success', false, 'code', 'locked');
  END IF;

  UPDATE billing_exceptions SET revoked_at = now(), revoked_by = p_actor_id
   WHERE venue_id = p_venue_id AND comedian_id = p_comedian_id AND revoked_at IS NULL;
  INSERT INTO billing_exceptions (venue_id, comedian_id, reason, created_by, expires_at)
  VALUES (p_venue_id, p_comedian_id, v_reason, p_actor_id, p_expires_at)
  RETURNING id INTO v_id;

  PERFORM billing_int_event('dues_exception_granted', p_actor_id, CASE WHEN v_admin THEN 'admin' ELSE 'owner' END,
    p_venue_id, NULL, NULL, NULL, NULL, v_reason, NULL, NULL, NULL, p_comedian_id::text, NULL);
  -- The reason is for the audit log and the venue; it is not sent to the comedian.
  INSERT INTO notifications (user_id, kind, title, body, link, dedupe_key)
  VALUES (p_comedian_id, 'dues_exception_granted', 'You can book at ' || v.name,
          'You can request spots there despite an overdue bill'
            || CASE WHEN p_expires_at IS NULL THEN '.'
                    ELSE ' until ' || to_char(p_expires_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY') || '.' END,
          '/payments', 'dues_exception:' || v_id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;
  RETURN jsonb_build_object('success', true, 'exception_id', v_id);
END;
$$;

CREATE OR REPLACE FUNCTION billing_revoke_exception(p_venue_id uuid, p_comedian_id uuid, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  e billing_exceptions%ROWTYPE;
  v_admin boolean := billing_int_is_admin(p_actor_id);
  v_name text;
BEGIN
  SELECT name INTO v_name FROM venues WHERE id = p_venue_id;
  IF v_name IS NULL OR NOT (v_admin OR billing_int_owns(p_venue_id, p_actor_id)) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  PERFORM billing_int_lock(p_venue_id);
  SELECT * INTO e FROM billing_exceptions
   WHERE venue_id = p_venue_id AND comedian_id = p_comedian_id AND revoked_at IS NULL
     AND (expires_at IS NULL OR expires_at > now())
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF NOT v_admin AND billing_int_is_admin(e.created_by) THEN
    RETURN jsonb_build_object('success', false, 'code', 'locked');
  END IF;
  UPDATE billing_exceptions SET revoked_at = now(), revoked_by = p_actor_id WHERE id = e.id;
  PERFORM billing_int_event('dues_exception_revoked', p_actor_id, CASE WHEN v_admin THEN 'admin' ELSE 'owner' END,
    p_venue_id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, p_comedian_id::text, NULL);
  INSERT INTO notifications (user_id, kind, title, body, link, dedupe_key)
  VALUES (p_comedian_id, 'dues_exception_revoked', 'Booking exception ended at ' || v_name,
          'An overdue bill there can block new spot requests again.',
          '/payments', 'dues_exception_revoked:' || e.id::text)
  ON CONFLICT (user_id, dedupe_key) DO NOTHING;
  RETURN jsonb_build_object('success', true);
END;
$$;

-- ---------------------------------------------------------------------------
-- Replaced: copies of the applied functions with one block each
-- ---------------------------------------------------------------------------

-- From 007.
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

-- From 029.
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
-- Privileges: service_role only.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION billing_int_owed_bills(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_dues_policy(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_has_exception(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_dues_status(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_int_dues_for_owner(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION spot_requests_dues_gate() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_dues_overview(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_set_dues_policy(uuid,uuid,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_admin_set_dues_override(uuid,uuid,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_grant_exception(uuid,uuid,uuid,text,timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_revoke_exception(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION apply_to_spot(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION accept_spot_request(uuid,uuid,text,uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION billing_int_owed_bills(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_dues_policy(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_has_exception(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_dues_status(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_int_dues_for_owner(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION spot_requests_dues_gate() TO service_role;
GRANT EXECUTE ON FUNCTION billing_dues_overview(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION billing_set_dues_policy(uuid,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION billing_admin_set_dues_override(uuid,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION billing_grant_exception(uuid,uuid,uuid,text,timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION billing_revoke_exception(uuid,uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION apply_to_spot(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION accept_spot_request(uuid,uuid,text,uuid) TO service_role;

-- Abort the whole migration if any is reachable by anon or authenticated, or
-- not by service_role.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'billing_int_owed_bills(uuid,uuid)'::regprocedure,
    'billing_int_dues_policy(uuid)'::regprocedure,
    'billing_int_has_exception(uuid,uuid)'::regprocedure,
    'billing_dues_status(uuid,uuid)'::regprocedure,
    'billing_int_dues_for_owner(uuid,uuid)'::regprocedure,
    'spot_requests_dues_gate()'::regprocedure,
    'billing_dues_overview(uuid,uuid)'::regprocedure,
    'billing_set_dues_policy(uuid,uuid,text)'::regprocedure,
    'billing_admin_set_dues_override(uuid,uuid,text)'::regprocedure,
    'billing_grant_exception(uuid,uuid,uuid,text,timestamptz)'::regprocedure,
    'billing_revoke_exception(uuid,uuid,uuid)'::regprocedure,
    'apply_to_spot(uuid,uuid)'::regprocedure,
    'accept_spot_request(uuid,uuid,text,uuid)'::regprocedure
  ] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION '036: % has the wrong privileges', f;
    END IF;
  END LOOP;
END $$;

COMMIT;

-- Check afterwards (expect: 11, 1, false, true):
--   select
--     (select count(*) from pg_proc where proname in ('billing_int_owed_bills','billing_int_dues_policy',
--        'billing_int_has_exception','billing_dues_status','billing_int_dues_for_owner','spot_requests_dues_gate',
--        'billing_dues_overview','billing_set_dues_policy','billing_admin_set_dues_override',
--        'billing_grant_exception','billing_revoke_exception')) as new_functions,
--     (select count(*) from pg_trigger where tgname = 'trg_spot_requests_overdue_gate') as gate_trigger,
--     has_function_privilege('authenticated', 'billing_dues_status(uuid,uuid)', 'EXECUTE') as client_can_call,
--     has_function_privilege('service_role', 'apply_to_spot(uuid,uuid)', 'EXECUTE') as api_can_apply;
