-- Migration: billing is on for every newly approved venue. Run by hand in the Supabase SQL editor,
-- after 043. Safe to run again.
--
-- Until now a venue had billing only after an admin switched it on. From here a new settings row
-- starts on, and approval creates the row if there is none. A row that already exists is never
-- touched, so a venue an admin switched off stays off, and existing venues keep their setting.

BEGIN;

ALTER TABLE venue_billing_settings ALTER COLUMN enabled SET DEFAULT true;

CREATE OR REPLACE FUNCTION billing_settings_on_approval()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO venue_billing_settings (venue_id, enabled)
  VALUES (NEW.id, true)
  ON CONFLICT (venue_id) DO NOTHING;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION billing_settings_on_approval() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_settings_on_approval() TO service_role;

DROP TRIGGER IF EXISTS trg_billing_settings_on_approval ON venues;
CREATE TRIGGER trg_billing_settings_on_approval
  AFTER UPDATE OF review_status ON venues
  FOR EACH ROW
  WHEN (NEW.review_status = 'approved' AND OLD.review_status IS DISTINCT FROM 'approved')
  EXECUTE FUNCTION billing_settings_on_approval();

COMMIT;

-- Check afterwards (expect: true, 1). Existing venues are listed by the second query, unchanged.
--   select
--     (select column_default from information_schema.columns
--       where table_name = 'venue_billing_settings' and column_name = 'enabled') as new_rows_start_on,
--     (select count(*) from pg_trigger where tgname = 'trg_billing_settings_on_approval') as trigger_count;
--   select v.name, s.enabled from venues v left join venue_billing_settings s on s.venue_id = v.id;
