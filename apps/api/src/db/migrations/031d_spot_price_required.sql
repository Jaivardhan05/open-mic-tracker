-- Migration 031d: a live spot must have a price (or an explicit Free = 0).
-- Apply manually in the Supabase SQL editor after 031c. Safe to re-run.
--
-- Why: spots are billed from the price locked when a request is accepted, and
-- price_to_paise(NULL) is 0, so a spot created with no price is quietly never
-- billed. The forms used to turn a blank amount into 0 or NULL without saying
-- so. From now on a spot that is live (not cancelled, with at least one place)
-- must carry a price: a number from 0 (Free) to 10000 with at most 2 decimals,
-- exactly the range price_to_paise accepts.
--
-- Scope, deliberately narrow:
--   * fires on INSERT and on UPDATE OF price, total_spots, is_cancelled only,
--     so the accept, cancel and swap functions (which touch available_spots)
--     never run into it;
--   * ignores cancelled spots and spots with no places, so old cancelled rows
--     that hold a NULL price stay as they are;
--   * changes no existing row. Checked live 2026-12-02: every live spot has a
--     valid price.
-- The function is SECURITY DEFINER because price_to_paise is not executable by
-- signed-in users; the trigger itself fires for every writer, including the
-- SQL editor (triggers are always on).

BEGIN;

CREATE OR REPLACE FUNCTION spots_price_required()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.is_cancelled OR NEW.total_spots <= 0 THEN
    RETURN NEW;
  END IF;

  IF NEW.price IS NULL THEN
    RAISE EXCEPTION 'Set a price for this spot, or choose Free.'
      USING ERRCODE = '23514';
  END IF;

  IF price_to_paise(NEW.price) IS NULL THEN
    RAISE EXCEPTION 'The price must be between 0 and 10000 rupees, with at most 2 decimals.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_spots_price_required ON spots;
CREATE TRIGGER trg_spots_price_required
  BEFORE INSERT OR UPDATE OF price, total_spots, is_cancelled ON spots
  FOR EACH ROW EXECUTE FUNCTION spots_price_required();

REVOKE ALL ON FUNCTION spots_price_required() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION spots_price_required() TO service_role;

-- Abort the whole migration if the function is reachable by anon or
-- authenticated, or not by service_role (same check as 024 and 029).
DO $$
DECLARE
  f regprocedure := 'spots_price_required()'::regprocedure;
BEGIN
  IF has_function_privilege('anon', f, 'EXECUTE')
     OR has_function_privilege('authenticated', f, 'EXECUTE')
     OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
    RAISE EXCEPTION '031d: spots_price_required() has the wrong privileges';
  END IF;
END $$;

COMMIT;

-- ---------------------------------------------------------------------------
-- Read-only check to run afterwards (expect: trigger_count 1, bad_rows 0):
--   select
--     (select count(*) from pg_trigger
--        where tgname = 'trg_spots_price_required' and not tgisinternal) as trigger_count,
--     (select count(*) from spots
--        where not is_cancelled and total_spots > 0
--          and (price is null or price_to_paise(price) is null)) as bad_rows;
-- ---------------------------------------------------------------------------
