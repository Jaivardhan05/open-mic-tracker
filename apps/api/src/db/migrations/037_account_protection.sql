-- 037: account protection (deactivation, and who may not be deactivated yet).
-- Run by hand in the Supabase SQL editor, after 036b. Safe to run again.
-- Additive: new functions, four triggers, four new audit actions;
-- billing_events_set_demo (031b) and billing_int_eligible (032) copied with one
-- rule each. No table or column changes.
--
-- An account cannot be deactivated or deleted while ANY of these hold:
--   * a bill it is on, as comedian or as venue owner, is 'sent',
--     'review_requested', 'submitted' or 'rejected';
--   * as comedian, it holds an accepted spot on a show that has not ended;
--   * as comedian, a paid spot it performed ended less than 15 days ago and
--     that fee is not yet finished with (settled, waived, closed or cancelled).
-- The admin function also refuses an admin account and an owner whose venue is
-- approved and not suspended. A trigger enforces the first three on every write
-- path, the SQL editor included.
--
-- Deactivating cancels the account's pending and waitlisted requests and drops
-- its draft bills. A deactivated comedian is never billed afterwards.
--
-- A signed-in user can no longer change their own users.is_active or users.email
-- (same pattern as the role protection in 022).
--
-- Result codes: not_found, is_admin, invalid_reason, bad_confirm, blocked,
-- not_deactivated, already_unlinked, not_unlinked.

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
  'dues_policy_changed', 'dues_exception_granted', 'dues_exception_revoked',
  'account_reactivated', 'dues_override_added', 'dues_override_removed'
));

-- From 031b: an account event about a 'TEST – ' user is demo too.
CREATE OR REPLACE FUNCTION billing_events_set_demo()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.is_demo := COALESCE(
    (SELECT b.is_demo FROM bills b WHERE b.id = NEW.bill_id),
    (SELECT bb.is_demo FROM billing_batches bb WHERE bb.id = NEW.batch_id),
    (SELECT v.name LIKE 'TEST – %' FROM venues v WHERE v.id = NEW.venue_id),
    CASE WHEN NEW.action IN ('account_deactivated', 'account_reactivated',
                             'dues_override_added', 'dues_override_removed')
         THEN NEW.comedian_name LIKE 'TEST – %' END,
    false
  );
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- What blocks
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION account_open_dues(p_user_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(*)::integer FROM bills b
   WHERE (b.comedian_id = p_user_id OR b.venue_owner_id = p_user_id)
     AND b.status IN ('sent', 'review_requested', 'submitted', 'rejected');
$$;

CREATE OR REPLACE FUNCTION account_deactivation_blockers(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_bills integer := account_open_dues(p_user_id);
  v_upcoming integer;
  v_recent integer;
  v_clear_at timestamptz;
  v_venues jsonb;
  v_admin boolean := billing_int_is_admin(p_user_id);
BEGIN
  SELECT count(*) INTO v_upcoming
    FROM spot_requests r
    JOIN spots s ON s.id = r.spot_id
    JOIN venue_shows sh ON sh.id = s.show_id
   WHERE r.comedian_id = p_user_id AND r.status = 'accepted'
     AND NOT s.is_cancelled AND NOT sh.is_cancelled
     AND venue_show_is_upcoming(sh.date, sh.end_time);

  SELECT count(*), max(x.ended_at) + interval '15 days'
    INTO v_recent, v_clear_at
    FROM (
      SELECT r.id, (sh.date + sh.end_time) AT TIME ZONE 'Asia/Kolkata' AS ended_at
        FROM spot_requests r
        JOIN spots s ON s.id = r.spot_id
        JOIN venue_shows sh ON sh.id = s.show_id
       WHERE r.comedian_id = p_user_id AND r.status = 'accepted'
         AND NOT s.is_cancelled AND NOT sh.is_cancelled
         AND NOT venue_show_is_upcoming(sh.date, sh.end_time)
         AND COALESCE(r.price_paise_at_accept, price_to_paise(s.price), 0) > 0
         -- Finished with: on a settled bill, or a fee the owner took off.
         AND NOT EXISTS (
           SELECT 1 FROM bill_lines l
             JOIN bills b ON b.id = l.bill_id
            WHERE l.request_id = r.id
              AND ((l.active AND b.status IN ('accepted', 'waived', 'paid_offline', 'closed_by_admin', 'paid', 'refunded'))
                   OR (NOT l.active AND l.removed_category IN
                       ('paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other'))))
    ) x
   WHERE x.ended_at > now() - interval '15 days';

  SELECT COALESCE(jsonb_agg(v.name ORDER BY v.name), '[]'::jsonb) INTO v_venues
    FROM venues v
   WHERE v.owner_id = p_user_id AND v.review_status = 'approved' AND NOT v.is_suspended;

  RETURN jsonb_build_object(
    'open_bills', v_bills,
    'upcoming_spots', v_upcoming,
    'recent_spots', v_recent,
    'recent_clear_at', v_clear_at,
    'live_venues', v_venues,
    'is_admin', v_admin,
    'blocked', v_admin OR v_bills > 0 OR v_upcoming > 0 OR v_recent > 0 OR jsonb_array_length(v_venues) > 0);
END;
$$;

-- ---------------------------------------------------------------------------
-- Backstop triggers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION users_account_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NOT (OLD.is_active AND NOT NEW.is_active) THEN
      RETURN NEW;
    END IF;
  END IF;
  b := account_deactivation_blockers(OLD.id);
  IF (b ->> 'open_bills')::integer > 0 THEN
    RAISE EXCEPTION 'This account has an open bill and cannot be removed' USING ERRCODE = '42501';
  END IF;
  IF (b ->> 'upcoming_spots')::integer > 0 THEN
    RAISE EXCEPTION 'This account has an upcoming accepted spot and cannot be removed' USING ERRCODE = '42501';
  END IF;
  IF (b ->> 'recent_spots')::integer > 0 THEN
    RAISE EXCEPTION 'This account performed a paid spot in the last 15 days and cannot be removed' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS users_3_account_guard_update ON users;
CREATE TRIGGER users_3_account_guard_update
  BEFORE UPDATE OF is_active ON users
  FOR EACH ROW EXECUTE FUNCTION users_account_guard();

DROP TRIGGER IF EXISTS users_3_account_guard_delete ON users;
CREATE TRIGGER users_3_account_guard_delete
  BEFORE DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION users_account_guard();

-- Client JWTs only; the API's service role and the SQL editor are unaffected.
CREATE OR REPLACE FUNCTION users_protect_account()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_jwt_role text;
BEGIN
  v_jwt_role := COALESCE(
    NULLIF(current_setting('request.jwt.claims', true), '')::json ->> 'role',
    current_setting('request.jwt.claim.role', true),
    ''
  );
  IF v_jwt_role NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  IF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    RAISE EXCEPTION 'is_active cannot be changed by the user' USING ERRCODE = '42501';
  END IF;
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    RAISE EXCEPTION 'email cannot be changed by the user' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS users_2_protect_account ON users;
CREATE TRIGGER users_2_protect_account
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION users_protect_account();

-- A closed bill cannot be reopened onto a deactivated account.
CREATE OR REPLACE FUNCTION bills_active_account_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status IN ('sent', 'review_requested', 'submitted', 'rejected')
     AND OLD.status NOT IN ('sent', 'review_requested', 'submitted', 'rejected')
     AND EXISTS (SELECT 1 FROM users u
                  WHERE u.id IN (NEW.comedian_id, NEW.venue_owner_id) AND NOT u.is_active) THEN
    RAISE EXCEPTION 'account_deactivated: this bill belongs to a deactivated account' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bills_active_account ON bills;
CREATE TRIGGER trg_bills_active_account
  BEFORE UPDATE OF status ON bills
  FOR EACH ROW EXECUTE FUNCTION bills_active_account_guard();

-- ---------------------------------------------------------------------------
-- Admin actions
-- ---------------------------------------------------------------------------

-- One audit row about an account (billing_int_event only knows bills and venues).
CREATE OR REPLACE FUNCTION account_int_event(p_action text, p_user_id uuid, p_admin_id uuid, p_reason text, p_typed boolean)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO billing_events (action, comedian_id, comedian_name, actor_id, actor_role, actor_name,
                              reason, reference, confirmed_typed)
  SELECT p_action, u.id, u.name, p_admin_id, 'admin',
         (SELECT a.name FROM users a WHERE a.id = p_admin_id), p_reason, u.id::text, p_typed
    FROM users u WHERE u.id = p_user_id;
$$;

-- Calling it again on a deactivated account succeeds with already = true, so
-- the API can retry the sign-in ban.
CREATE OR REPLACE FUNCTION admin_deactivate_account(
  p_user_id uuid, p_admin_id uuid, p_reason text, p_confirm text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  u users%ROWTYPE;
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_blockers jsonb;
  v_venue uuid;
  v_cancelled integer;
  v_drafts integer := 0;
  d record;
BEGIN
  IF NOT billing_int_is_admin(p_admin_id) OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF billing_int_is_admin(p_user_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'is_admin');
  END IF;
  IF char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;
  IF p_confirm IS DISTINCT FROM 'deactivate' THEN
    RETURN jsonb_build_object('success', false, 'code', 'bad_confirm');
  END IF;

  -- Venue locks first (the order bill sending uses), then the account.
  FOR v_venue IN
    SELECT x.id FROM (
      SELECT v.id FROM venues v
        JOIN spots s ON s.venue_producer_id = v.owner_id
        JOIN spot_requests r ON r.spot_id = s.id
       WHERE r.comedian_id = p_user_id
      UNION
      SELECT b.venue_id FROM bills b WHERE b.comedian_id = p_user_id
      UNION
      SELECT v.id FROM venues v WHERE v.owner_id = p_user_id
    ) x ORDER BY x.id
  LOOP
    PERFORM billing_int_lock(v_venue);
  END LOOP;
  SELECT * INTO u FROM users WHERE id = p_user_id FOR UPDATE;
  IF NOT u.is_active THEN
    RETURN jsonb_build_object('success', true, 'already', true);
  END IF;

  v_blockers := account_deactivation_blockers(p_user_id);
  IF (v_blockers ->> 'blocked')::boolean THEN
    RETURN jsonb_build_object('success', false, 'code', 'blocked', 'blockers', v_blockers);
  END IF;

  UPDATE spot_requests SET status = 'cancelled_by_comedian', decided_at = now()
   WHERE comedian_id = p_user_id AND status IN ('pending', 'waitlisted');
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;

  -- Drafts the account is on: not sent yet, so they are dropped.
  FOR d IN
    SELECT id, venue_id, batch_id FROM bills
     WHERE (comedian_id = p_user_id OR venue_owner_id = p_user_id) AND status = 'draft'
     ORDER BY id
  LOOP
    PERFORM billing_int_release_active(d.id, 'batch_discarded', 'The account was deactivated');
    UPDATE bills SET status = 'void', voided_at = now(), voided_by = p_admin_id,
                     void_reason = 'The account was deactivated'
     WHERE id = d.id;
    PERFORM billing_int_event('bill_voided', p_admin_id, 'admin', d.venue_id, d.id, d.batch_id,
                              NULL, NULL, 'The account was deactivated', NULL, 'draft', 'void', NULL, NULL);
    v_drafts := v_drafts + 1;
  END LOOP;

  UPDATE users SET is_active = false WHERE id = p_user_id;
  PERFORM account_int_event('account_deactivated', p_user_id, p_admin_id, v_reason, true);
  RETURN jsonb_build_object('success', true, 'already', false,
                            'cancelled_requests', v_cancelled, 'dropped_drafts', v_drafts);
END;
$$;

CREATE OR REPLACE FUNCTION admin_reactivate_account(p_user_id uuid, p_admin_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  u users%ROWTYPE;
  v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF NOT billing_int_is_admin(p_admin_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  SELECT * INTO u FROM users WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;
  IF u.is_active THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_deactivated');
  END IF;
  UPDATE users SET is_active = true WHERE id = p_user_id;
  PERFORM account_int_event('account_reactivated', p_user_id, p_admin_id, v_reason, NULL);
  RETURN jsonb_build_object('success', true);
END;
$$;

-- p_unlinked true = add the override (stop email matching), false = remove it.
CREATE OR REPLACE FUNCTION admin_set_email_unlink(p_user_id uuid, p_admin_id uuid, p_reason text, p_unlinked boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_n integer;
BEGIN
  IF NOT billing_int_is_admin(p_admin_id) OR p_unlinked IS NULL
     OR NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found');
  END IF;
  IF char_length(v_reason) < 10 OR char_length(v_reason) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_reason');
  END IF;
  IF p_unlinked THEN
    INSERT INTO dues_identity_overrides (user_id, reason, created_by)
    VALUES (p_user_id, v_reason, p_admin_id)
    ON CONFLICT (user_id) DO NOTHING;
  ELSE
    DELETE FROM dues_identity_overrides WHERE user_id = p_user_id;
  END IF;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    RETURN jsonb_build_object('success', false, 'code',
                              CASE WHEN p_unlinked THEN 'already_unlinked' ELSE 'not_unlinked' END);
  END IF;
  PERFORM account_int_event(CASE WHEN p_unlinked THEN 'dues_override_added' ELSE 'dues_override_removed' END,
                            p_user_id, p_admin_id, v_reason, NULL);
  RETURN jsonb_build_object('success', true);
END;
$$;

-- ---------------------------------------------------------------------------
-- Replaced: from 032, with one rule added
-- ---------------------------------------------------------------------------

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
     -- 037: a deactivated comedian is never billed.
     AND EXISTS (SELECT 1 FROM users cu WHERE cu.id = r.comedian_id AND cu.is_active)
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

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION account_open_dues(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION account_open_dues(uuid) TO service_role;
REVOKE ALL ON FUNCTION account_deactivation_blockers(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION account_deactivation_blockers(uuid) TO service_role;
REVOKE ALL ON FUNCTION users_account_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION users_account_guard() TO service_role;
REVOKE ALL ON FUNCTION users_protect_account() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION users_protect_account() TO service_role;
REVOKE ALL ON FUNCTION bills_active_account_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION bills_active_account_guard() TO service_role;
REVOKE ALL ON FUNCTION account_int_event(text,uuid,uuid,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION account_int_event(text,uuid,uuid,text,boolean) TO service_role;
REVOKE ALL ON FUNCTION admin_deactivate_account(uuid,uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION admin_deactivate_account(uuid,uuid,text,text) TO service_role;
REVOKE ALL ON FUNCTION admin_reactivate_account(uuid,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION admin_reactivate_account(uuid,uuid,text) TO service_role;
REVOKE ALL ON FUNCTION admin_set_email_unlink(uuid,uuid,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION admin_set_email_unlink(uuid,uuid,text,boolean) TO service_role;
REVOKE ALL ON FUNCTION billing_events_set_demo() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_events_set_demo() TO service_role;
REVOKE ALL ON FUNCTION billing_int_eligible(uuid,date,date,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_int_eligible(uuid,date,date,timestamptz) TO service_role;

-- Abort the whole migration if any is reachable by anon or authenticated, or
-- not by service_role.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'account_open_dues(uuid)'::regprocedure,
    'account_deactivation_blockers(uuid)'::regprocedure,
    'users_account_guard()'::regprocedure,
    'users_protect_account()'::regprocedure,
    'bills_active_account_guard()'::regprocedure,
    'account_int_event(text,uuid,uuid,text,boolean)'::regprocedure,
    'admin_deactivate_account(uuid,uuid,text,text)'::regprocedure,
    'admin_reactivate_account(uuid,uuid,text)'::regprocedure,
    'admin_set_email_unlink(uuid,uuid,text,boolean)'::regprocedure,
    'billing_events_set_demo()'::regprocedure,
    'billing_int_eligible(uuid,date,date,timestamptz)'::regprocedure
  ] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION '037: % has the wrong privileges', f;
    END IF;
  END LOOP;
END $$;

COMMIT;

-- Check afterwards (expect: 8, 4, false, true):
--   select
--     (select count(*) from pg_proc where proname in ('account_open_dues','account_deactivation_blockers',
--        'users_account_guard','users_protect_account','bills_active_account_guard','account_int_event',
--        'admin_deactivate_account','admin_reactivate_account')) as functions,
--     (select count(*) from pg_trigger where tgname in ('users_2_protect_account','users_3_account_guard_update',
--        'users_3_account_guard_delete','trg_bills_active_account')) as triggers,
--     has_function_privilege('authenticated', 'admin_deactivate_account(uuid,uuid,text,text)', 'EXECUTE') as client_can_call,
--     has_function_privilege('service_role', 'admin_set_email_unlink(uuid,uuid,text,boolean)', 'EXECUTE') as api_can_call;
