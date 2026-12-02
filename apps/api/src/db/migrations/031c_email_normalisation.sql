-- Migration: normalised email, the matching key for the dues gate (decision NQ1).
-- Apply manually against Supabase AFTER 031b. See specs/payments-manual-upi.md
-- (section 5 "031c" and section 9).
--
-- What this adds:
--   * users.email_normalized     a MATCHING KEY, not an identity: non-unique, never
--                                blocks signup, many accounts may share one value
--   * email_alias_rules          which providers treat dots / +tags as aliases
--                                (edited only by SQL; no client access)
--   * dues_identity_overrides    an account listed here is excluded from email
--                                matching (admin override; no client access)
--   * normalize_email(text)      the pure rule, service_role only
--   * a trigger on users         fills the key on every insert and update
--
-- Rules (spec section 9): every address is lower-cased. Beyond that the key
-- changes ONLY for domains listed in email_alias_rules: dots are stripped only
-- for gmail.com / googlemail.com (canonical gmail.com); a +tag is stripped only
-- for the listed providers; any unlisted domain is lower-cased and nothing else.
-- That errs toward NOT matching: missing an alias is less harmful than telling
-- an honest comedian they owe someone else's dues.
--
-- Design notes:
--   * The signup function handle_new_user() is NOT touched (decided 2026-11-29).
--     Its live body only inserts into users, so the trigger below fills the key.
--   * The trigger recomputes the key on EVERY insert and update, not only when the
--     email changes. A signed-in user may update their own users row (the
--     users_update_own policy), so a trigger limited to "UPDATE OF email" would
--     let them overwrite their own key and dodge dues matching.
--   * The trigger function is SECURITY DEFINER so it can read email_alias_rules
--     when an authenticated user updates their own row. It only ever sets
--     NEW.email_normalized.
--   * normalize_email is STABLE, not IMMUTABLE: it reads email_alias_rules.
--   * The backfill rewrites users.updated_at on every row (an existing trigger
--     may do that); harmless, noted for honesty.
--
-- Safe to re-run. Ends with a check that aborts the migration if anything is off.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Rule tables (no client access)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS email_alias_rules (
  domain text PRIMARY KEY CHECK (domain = lower(domain) AND domain NOT LIKE '%@%'),
  canonical_domain text CHECK (canonical_domain IS NULL OR canonical_domain = lower(canonical_domain)),
  strip_dots boolean NOT NULL DEFAULT false,
  strip_plus boolean NOT NULL DEFAULT false
);

INSERT INTO email_alias_rules (domain, canonical_domain, strip_dots, strip_plus) VALUES
  ('gmail.com',       'gmail.com', true,  true),
  ('googlemail.com',  'gmail.com', true,  true),
  ('outlook.com',     NULL,        false, true),
  ('hotmail.com',     NULL,        false, true),
  ('live.com',        NULL,        false, true),
  ('icloud.com',      NULL,        false, true),
  ('me.com',          NULL,        false, true),
  ('proton.me',       NULL,        false, true),
  ('protonmail.com',  NULL,        false, true),
  ('fastmail.com',    NULL,        false, true)
ON CONFLICT (domain) DO NOTHING;

CREATE TABLE IF NOT EXISTS dues_identity_overrides (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (char_length(btrim(reason)) >= 5),
  created_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. The key column and the pure rule
-- ---------------------------------------------------------------------------

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_normalized text;
CREATE INDEX IF NOT EXISTS idx_users_email_normalized ON users (email_normalized);

CREATE OR REPLACE FUNCTION normalize_email(p_email text)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_email text := lower(btrim(COALESCE(p_email, '')));
  v_at int := position('@' in v_email);
  v_local text;
  v_domain text;
  v_rule email_alias_rules%ROWTYPE;
  v_stripped text;
BEGIN
  -- Not a plausible address (users.email already has a CHECK): lower-case only.
  IF v_at <= 1 OR v_at = char_length(v_email) THEN
    RETURN NULLIF(v_email, '');
  END IF;

  v_local := substr(v_email, 1, v_at - 1);
  v_domain := substr(v_email, v_at + 1);

  SELECT * INTO v_rule FROM email_alias_rules WHERE domain = v_domain;
  IF FOUND THEN
    IF v_rule.strip_plus THEN
      v_stripped := split_part(v_local, '+', 1);
      IF v_stripped <> '' THEN      -- "+tag@x" keeps its local part rather than emptying it
        v_local := v_stripped;
      END IF;
    END IF;
    IF v_rule.strip_dots THEN
      v_stripped := replace(v_local, '.', '');
      IF v_stripped <> '' THEN
        v_local := v_stripped;
      END IF;
    END IF;
    v_domain := COALESCE(v_rule.canonical_domain, v_domain);
  END IF;

  RETURN v_local || '@' || v_domain;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Trigger: the key is always computed by the database, never by a client
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION users_set_email_normalized()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  NEW.email_normalized := normalize_email(NEW.email);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_email_normalized ON users;
CREATE TRIGGER trg_users_email_normalized
  BEFORE INSERT OR UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION users_set_email_normalized();

-- Backfill: every existing row gets its key (the trigger computes it).
UPDATE users SET email = email WHERE email_normalized IS NULL;

-- ---------------------------------------------------------------------------
-- 4. Access: RLS on, no client access to the two new tables, functions closed
-- ---------------------------------------------------------------------------

ALTER TABLE email_alias_rules       ENABLE ROW LEVEL SECURITY;
ALTER TABLE dues_identity_overrides ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON email_alias_rules, dues_identity_overrides FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON email_alias_rules, dues_identity_overrides TO service_role;
REVOKE TRUNCATE ON email_alias_rules, dues_identity_overrides FROM service_role;

REVOKE ALL ON FUNCTION normalize_email(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION users_set_email_normalized() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION normalize_email(text) TO service_role;
GRANT EXECUTE ON FUNCTION users_set_email_normalized() TO service_role;

-- ---------------------------------------------------------------------------
-- 5. Abort the whole migration if anything is off
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  bad text := '';
  t text;
  r text;
  p text;
BEGIN
  IF (SELECT count(*) FROM users WHERE email_normalized IS NULL) <> 0 THEN
    bad := bad || ' [users with no email_normalized]';
  END IF;

  FOREACH t IN ARRAY ARRAY['email_alias_rules', 'dues_identity_overrides'] LOOP
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = ('public.' || t)::regclass) THEN
      bad := bad || ' [rls off: ' || t || ']';
    END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) THEN
          bad := bad || ' [' || r || ' has ' || p || ' on ' || t || ']';
        END IF;
      END LOOP;
    END LOOP;
    IF has_table_privilege('service_role', 'public.' || t, 'TRUNCATE') THEN
      bad := bad || ' [service_role can TRUNCATE ' || t || ']';
    END IF;
  END LOOP;

  IF has_function_privilege('anon', 'normalize_email(text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'normalize_email(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'users_set_email_normalized()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'users_set_email_normalized()', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'normalize_email(text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'users_set_email_normalized()', 'EXECUTE') THEN
    bad := bad || ' [function grants wrong]';
  END IF;

  -- The rule itself, on fixed samples.
  IF normalize_email('John.Smith+gig@Gmail.com') <> 'johnsmith@gmail.com'
     OR normalize_email('johnsmith@googlemail.com') <> 'johnsmith@gmail.com'
     OR normalize_email('john.smith@company.com') <> 'john.smith@company.com'
     OR normalize_email('Name+x@outlook.com') <> 'name@outlook.com'
     OR normalize_email('na.me@outlook.com') <> 'na.me@outlook.com'
     OR normalize_email('A+b@Yahoo.com') <> 'a+b@yahoo.com' THEN
    bad := bad || ' [normalize_email gives a wrong answer on a sample]';
  END IF;

  IF bad <> '' THEN
    RAISE EXCEPTION 'Email normalisation is wrong:%', bad;
  END IF;
END;
$$;

COMMIT;

-- CHECKS to run after applying (counts only; no emails are shown):
--   select count(*) filter (where email_normalized is null) as null_keys, count(*) as users from users;
--     -- expect null_keys = 0
--   select count(*) as accounts_sharing_a_key from (
--     select email_normalized from users group by 1 having count(*) > 1) s;
--     -- expect 0 today (Step 0 found no collisions)
--   select has_table_privilege('authenticated','email_alias_rules','SELECT') as can_read_rules;  -- expect false
