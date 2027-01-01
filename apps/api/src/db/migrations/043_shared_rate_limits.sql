-- Migration: a request counter shared by every running copy of the API. Run by hand in the
-- Supabase SQL editor, after 042. Safe to run again.
--
-- A hosted API can run as several copies, and a limit counted in memory is then counted once per
-- copy. The limits that stop guessing or costly work (uploads, payment submissions, the reserved
-- comedian search) are counted here instead. Without this migration the API counts in memory.

BEGIN;

CREATE TABLE IF NOT EXISTS rate_limits (
  key text PRIMARY KEY CHECK (length(key) <= 200),
  hits integer NOT NULL,
  reset_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limits_reset_at_idx ON rate_limits (reset_at);

ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE rate_limits TO service_role;

-- Counts one request and returns the count so far in the current window.
CREATE OR REPLACE FUNCTION rate_limit_hit(p_key text, p_window_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r rate_limits%ROWTYPE;
BEGIN
  INSERT INTO rate_limits AS l (key, hits, reset_at)
  VALUES (p_key, 1, now() + make_interval(secs => p_window_seconds))
  ON CONFLICT (key) DO UPDATE
     SET hits = CASE WHEN l.reset_at <= now() THEN 1 ELSE l.hits + 1 END,
         reset_at = CASE WHEN l.reset_at <= now() THEN EXCLUDED.reset_at ELSE l.reset_at END
  RETURNING * INTO r;

  -- Now and then, drop windows that ended long ago.
  IF random() < 0.01 THEN
    DELETE FROM rate_limits WHERE reset_at < now() - interval '1 day';
  END IF;

  RETURN jsonb_build_object('hits', r.hits, 'reset_at', r.reset_at);
END;
$$;

REVOKE ALL ON FUNCTION rate_limit_hit(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION rate_limit_hit(text, integer) TO service_role;

DO $$
BEGIN
  IF has_table_privilege('anon', 'rate_limits', 'SELECT')
     OR has_table_privilege('authenticated', 'rate_limits', 'SELECT')
     OR has_function_privilege('anon', 'rate_limit_hit(text, integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'rate_limit_hit(text, integer)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'rate_limit_hit(text, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION '043: wrong privileges';
  END IF;
END;
$$;

COMMIT;
