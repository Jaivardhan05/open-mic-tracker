-- 036b: the admin may give a dues exception to any comedian.
-- Run by hand in the Supabase SQL editor, after 036. Safe to run again.
-- Replaces one function from 036. An account blocked only through a matching
-- email cannot make a request and has no bill at the venue, so the "linked to
-- this venue" rule left nobody able to allow it. The rule now applies to owners
-- only. The target must be a comedian account.
--
-- Replaces any earlier exception of the pair. An owner cannot replace or remove
-- one the admin gave.

BEGIN;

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
     OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_comedian_id AND u.role::text = 'comedian')
     OR (NOT v_admin AND NOT EXISTS (
       SELECT 1 FROM bills b WHERE b.venue_id = p_venue_id AND b.comedian_id = p_comedian_id
       UNION ALL
       SELECT 1 FROM spot_requests r JOIN spots sp ON sp.id = r.spot_id
        WHERE sp.venue_producer_id = v.owner_id AND r.comedian_id = p_comedian_id)) THEN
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

REVOKE ALL ON FUNCTION billing_grant_exception(uuid,uuid,uuid,text,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_grant_exception(uuid,uuid,uuid,text,timestamptz) TO service_role;

DO $$
BEGIN
  IF has_function_privilege('anon', 'billing_grant_exception(uuid,uuid,uuid,text,timestamptz)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'billing_grant_exception(uuid,uuid,uuid,text,timestamptz)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'billing_grant_exception(uuid,uuid,uuid,text,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION '036b: wrong privileges';
  END IF;
END $$;

COMMIT;

-- Check afterwards (expect: true, false, true):
--   select
--     (select prosrc like '%NOT v_admin AND NOT EXISTS%' from pg_proc where proname = 'billing_grant_exception') as updated,
--     has_function_privilege('authenticated', 'billing_grant_exception(uuid,uuid,uuid,text,timestamptz)', 'EXECUTE') as client_can_call,
--     has_function_privilege('service_role', 'billing_grant_exception(uuid,uuid,uuid,text,timestamptz)', 'EXECUTE') as api_can_call;
