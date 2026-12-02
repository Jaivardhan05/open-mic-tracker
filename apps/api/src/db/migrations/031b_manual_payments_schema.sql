-- Migration: schema and guards for the manual-UPI payment flow (bills, billing
-- batches, payment submissions, messages). STRUCTURE ONLY: no function that
-- creates or sends a bill, no route, no behaviour. Billing stays OFF.
-- Apply manually against Supabase AFTER 031a (and its enum check), BEFORE 031c.
-- See specs/payments-manual-upi.md (section 5 "031b", Step 1).
--
-- What this adds or changes (all additive and backward compatible; every 030
-- table is empty and billing is off):
--   * billing_batches            the owner's review session (one open per venue)
--   * bills                      new columns; week_start becomes nullable; the
--                                one-bill-per-week index is dropped; one bill per
--                                comedian per batch instead; new CHECKs
--   * billing_bills_guard()      REPLACED: keeps every 030 guarantee and adds the
--                                transition whitelist, frozen payee/UTR/due-days
--                                snapshots, and the "accepted only by the venue
--                                owner's own accepted submission" lock (Rule 5)
--   * bill_lines                 removed_category, reinstated; the billed-once
--                                (one decision per request) unique index
--   * billing_lines_guard()      REPLACED: adds the two controlled exceptions
--   * payment_submissions, submission_files, bill_messages (+ guards)
--   * billing_events            more actions and columns; demo flag also derived
--                                from a batch or the venue name
--   * billing_settings, venue_billing_settings   new columns
--   * billing_window_unlocks
--   * venue_shows               past-date guard (X6, R49); the 030 source-change
--                                flag also fires on date/time changes
--
-- Conventions kept from 030: guard triggers are ALWAYS ON for every caller
-- (service role and SQL editor included; the accepted limit is that a superuser
-- can DISABLE a trigger); only demo rows ('TEST – ' venues) can be deleted;
-- every table has RLS on and ALL privileges revoked from anon and authenticated,
-- with only the SELECT grants below; every new function is REVOKEd from
-- PUBLIC, anon and authenticated and GRANTed to service_role.
--
-- "Controlled exceptions" use a transaction-local setting that only the later
-- SQL functions set (billing.line_op = 'restore' | 'revise'; billing.purge =
-- 'on'). A browser client cannot set it: it can only call the SECURITY DEFINER
-- functions, which are closed to it. This is a second lock, not the first.
--
-- Safe to re-run. Ends with a check that aborts the whole migration if RLS,
-- grants, guards or indexes are wrong.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Settings columns (billing_settings, venue_billing_settings)
-- ---------------------------------------------------------------------------

ALTER TABLE billing_settings
  ADD COLUMN IF NOT EXISTS review_rounds_max smallint NOT NULL DEFAULT 2 CHECK (review_rounds_max BETWEEN 1 AND 10),
  ADD COLUMN IF NOT EXISTS reject_max smallint NOT NULL DEFAULT 3 CHECK (reject_max BETWEEN 1 AND 10),
  ADD COLUMN IF NOT EXISTS escalate_after_days smallint NOT NULL DEFAULT 7 CHECK (escalate_after_days BETWEEN 1 AND 60),
  ADD COLUMN IF NOT EXISTS owner_nudge_hours integer NOT NULL DEFAULT 48 CHECK (owner_nudge_hours BETWEEN 1 AND 720),
  ADD COLUMN IF NOT EXISTS proof_retention_days integer NOT NULL DEFAULT 180 CHECK (proof_retention_days BETWEEN 30 AND 3650),
  ADD COLUMN IF NOT EXISTS max_files_per_submission smallint NOT NULL DEFAULT 3 CHECK (max_files_per_submission BETWEEN 1 AND 3),
  ADD COLUMN IF NOT EXISTS max_file_bytes integer NOT NULL DEFAULT 5242880 CHECK (max_file_bytes BETWEEN 100000 AND 10485760),
  ADD COLUMN IF NOT EXISTS submissions_per_bill_per_day smallint NOT NULL DEFAULT 5 CHECK (submissions_per_bill_per_day BETWEEN 1 AND 50),
  ADD COLUMN IF NOT EXISTS max_bill_age_days smallint NOT NULL DEFAULT 56 CHECK (max_bill_age_days BETWEEN 7 AND 365),
  ADD COLUMN IF NOT EXISTS max_range_days smallint NOT NULL DEFAULT 92 CHECK (max_range_days BETWEEN 1 AND 366),
  ADD COLUMN IF NOT EXISTS owner_nudge_days smallint NOT NULL DEFAULT 3 CHECK (owner_nudge_days BETWEEN 1 AND 60),
  ADD COLUMN IF NOT EXISTS unbilled_alert_days smallint NOT NULL DEFAULT 7 CHECK (unbilled_alert_days BETWEEN 1 AND 90),
  ADD COLUMN IF NOT EXISTS revision_grace_days smallint NOT NULL DEFAULT 3 CHECK (revision_grace_days BETWEEN 1 AND 14),
  ADD COLUMN IF NOT EXISTS max_revisions_per_bill smallint NOT NULL DEFAULT 3 CHECK (max_revisions_per_bill BETWEEN 1 AND 10),
  ADD COLUMN IF NOT EXISTS max_open_bills_per_comedian_venue smallint NOT NULL DEFAULT 3 CHECK (max_open_bills_per_comedian_venue BETWEEN 1 AND 20),
  ADD COLUMN IF NOT EXISTS pair_reject_max smallint NOT NULL DEFAULT 6 CHECK (pair_reject_max BETWEEN 1 AND 50),
  ADD COLUMN IF NOT EXISTS pair_reject_window_days smallint NOT NULL DEFAULT 30 CHECK (pair_reject_window_days BETWEEN 1 AND 365);

ALTER TABLE venue_billing_settings
  ADD COLUMN IF NOT EXISTS payee_upi_id text,
  ADD COLUMN IF NOT EXISTS payee_name text,
  ADD COLUMN IF NOT EXISTS payee_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS payee_changed_at timestamptz,
  ADD COLUMN IF NOT EXISTS utr_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS utr_setting_changed_at timestamptz;

ALTER TABLE venue_billing_settings DROP CONSTRAINT IF EXISTS venue_billing_settings_payee_upi_format;
ALTER TABLE venue_billing_settings ADD CONSTRAINT venue_billing_settings_payee_upi_format
  CHECK (payee_upi_id IS NULL OR payee_upi_id ~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9.-]{1,32}$');
-- A payee handle can only be stored once the owner has confirmed it.
ALTER TABLE venue_billing_settings DROP CONSTRAINT IF EXISTS venue_billing_settings_payee_confirmed;
ALTER TABLE venue_billing_settings ADD CONSTRAINT venue_billing_settings_payee_confirmed
  CHECK (payee_upi_id IS NULL OR payee_confirmed_at IS NOT NULL);

-- Spots whose show is on or after billable_from are billable despite their age.
-- Written only by an admin function (Step 8).
CREATE TABLE IF NOT EXISTS billing_window_unlocks (
  venue_id uuid PRIMARY KEY REFERENCES venues(id) ON DELETE RESTRICT,
  billable_from date NOT NULL,
  unlocked_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (char_length(btrim(reason)) >= 10),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. Billing batches
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS billing_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  coverage_kind text NOT NULL CHECK (coverage_kind IN ('week', 'all_unbilled', 'range')),
  covers_from date,
  covers_to date,
  -- The instant the batch was opened: a spot whose show ended later belongs to the next batch.
  covers_until timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sent', 'discarded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  discarded_at timestamptz,
  -- Set by the guard trigger from the venue name, never by the caller.
  is_demo boolean NOT NULL DEFAULT false,
  CHECK (covers_from IS NULL OR covers_to IS NULL OR covers_from <= covers_to),
  CONSTRAINT billing_batches_sent_fields CHECK (status <> 'sent' OR sent_at IS NOT NULL),
  CONSTRAINT billing_batches_discarded_fields CHECK (status <> 'discarded' OR discarded_at IS NOT NULL)
);

-- At most one open batch per venue.
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_batches_one_open_per_venue
  ON billing_batches (venue_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_billing_batches_venue ON billing_batches (venue_id, created_at);

CREATE OR REPLACE FUNCTION billing_batches_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT OLD.is_demo THEN
      RAISE EXCEPTION 'A real billing batch cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' THEN
      RAISE EXCEPTION 'A billing batch must be created open.';
    END IF;
    NEW.is_demo := COALESCE((SELECT v.name LIKE 'TEST – %' FROM venues v WHERE v.id = NEW.venue_id), false);
    RETURN NEW;
  END IF;

  -- UPDATE: identity and coverage never change; open moves to sent or discarded, once.
  IF (NEW.id, NEW.venue_id, NEW.created_by, NEW.coverage_kind, NEW.covers_from, NEW.covers_to,
      NEW.covers_until, NEW.created_at, NEW.is_demo)
     IS DISTINCT FROM
     (OLD.id, OLD.venue_id, OLD.created_by, OLD.coverage_kind, OLD.covers_from, OLD.covers_to,
      OLD.covers_until, OLD.created_at, OLD.is_demo) THEN
    RAISE EXCEPTION 'The identity and coverage of a billing batch cannot change.';
  END IF;
  IF OLD.status <> 'open' THEN
    IF (NEW.status, NEW.sent_at, NEW.discarded_at) IS DISTINCT FROM (OLD.status, OLD.sent_at, OLD.discarded_at) THEN
      RAISE EXCEPTION 'A % billing batch cannot change.', OLD.status;
    END IF;
  ELSIF NEW.status NOT IN ('open', 'sent', 'discarded') THEN
    RAISE EXCEPTION 'Invalid batch status.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_billing_batches_guard ON billing_batches;
CREATE TRIGGER trg_billing_batches_guard BEFORE INSERT OR UPDATE OR DELETE ON billing_batches
  FOR EACH ROW EXECUTE FUNCTION billing_batches_guard();

-- ---------------------------------------------------------------------------
-- 3. bills: new columns and constraints
-- ---------------------------------------------------------------------------

ALTER TABLE bills
  ADD COLUMN IF NOT EXISTS root_bill_id uuid REFERENCES bills(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS revision smallint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  ADD COLUMN IF NOT EXISTS payee_upi_snapshot text,
  ADD COLUMN IF NOT EXISTS payee_name_snapshot text,
  ADD COLUMN IF NOT EXISTS review_rounds smallint NOT NULL DEFAULT 0 CHECK (review_rounds >= 0),
  ADD COLUMN IF NOT EXISTS reject_count smallint NOT NULL DEFAULT 0 CHECK (reject_count >= 0),
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS escalation_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS accepted_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz,
  ADD COLUMN IF NOT EXISTS closed_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS close_reason text,
  ADD COLUMN IF NOT EXISTS utr_required_snapshot boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS due_days_snapshot smallint CHECK (due_days_snapshot IS NULL OR due_days_snapshot BETWEEN 3 AND 14),
  -- NULL only for a row created before this design.
  ADD COLUMN IF NOT EXISTS batch_id uuid REFERENCES billing_batches(id) ON DELETE RESTRICT,
  -- Earliest and latest show date of the active lines, frozen at send. Descriptive only, never a guard.
  ADD COLUMN IF NOT EXISTS covers_from date,
  ADD COLUMN IF NOT EXISTS covers_to date;

-- No fixed week any more: the Monday CHECK passes NULL, the identity guard still freezes it.
ALTER TABLE bills ALTER COLUMN week_start DROP NOT NULL;
DROP INDEX IF EXISTS idx_bills_one_live_per_week;

-- One bill per comedian per batch (a superseded or void row frees the slot).
CREATE UNIQUE INDEX IF NOT EXISTS idx_bills_one_per_batch_comedian
  ON bills (batch_id, comedian_id) WHERE status NOT IN ('void', 'superseded');
CREATE INDEX IF NOT EXISTS idx_bills_root ON bills (root_bill_id);
CREATE INDEX IF NOT EXISTS idx_bills_batch ON bills (batch_id);

-- Replaced: the sent-or-later list now includes the new statuses.
ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_sent_fields;
ALTER TABLE bills ADD CONSTRAINT bills_sent_fields CHECK (
  status NOT IN ('sent', 'review_requested', 'submitted', 'accepted', 'rejected', 'superseded',
                 'closed_by_admin', 'paid', 'paid_offline', 'waived', 'refunded')
  OR (sent_at IS NOT NULL AND due_at IS NOT NULL AND payment_mode IS NOT NULL)
);

ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_payee_snapshot_when_sent;
ALTER TABLE bills ADD CONSTRAINT bills_payee_snapshot_when_sent CHECK (
  status NOT IN ('sent', 'review_requested', 'submitted', 'accepted', 'rejected', 'superseded',
                 'closed_by_admin', 'paid_offline', 'waived')
  OR COALESCE(char_length(btrim(payee_upi_snapshot)), 0) > 0
);

ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_accepted_fields;
ALTER TABLE bills ADD CONSTRAINT bills_accepted_fields CHECK (
  status <> 'accepted' OR (accepted_at IS NOT NULL AND accepted_by IS NOT NULL AND accepted_by = venue_owner_id)
);

ALTER TABLE bills DROP CONSTRAINT IF EXISTS bills_closed_fields;
ALTER TABLE bills ADD CONSTRAINT bills_closed_fields CHECK (
  status <> 'closed_by_admin'
  OR (closed_at IS NOT NULL AND closed_by IS NOT NULL AND COALESCE(char_length(btrim(close_reason)), 0) >= 10)
);

-- ---------------------------------------------------------------------------
-- 4. bill_lines: removal category, reinstated flag, billed-once index
-- ---------------------------------------------------------------------------

ALTER TABLE bill_lines
  ADD COLUMN IF NOT EXISTS removed_category text,
  ADD COLUMN IF NOT EXISTS reinstated boolean NOT NULL DEFAULT false;

ALTER TABLE bill_lines DROP CONSTRAINT IF EXISTS bill_lines_removed_category_values;
ALTER TABLE bill_lines ADD CONSTRAINT bill_lines_removed_category_values CHECK (
  removed_category IS NULL OR removed_category IN (
    'paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other',
    'source_cancelled', 'source_changed', 'superseded', 'batch_discarded')
);
-- Every removed line says why; an active line carries no category.
ALTER TABLE bill_lines DROP CONSTRAINT IF EXISTS bill_lines_inactive_has_category;
ALTER TABLE bill_lines ADD CONSTRAINT bill_lines_inactive_has_category CHECK (active OR removed_category IS NOT NULL);
ALTER TABLE bill_lines DROP CONSTRAINT IF EXISTS bill_lines_active_no_category;
ALTER TABLE bill_lines ADD CONSTRAINT bill_lines_active_no_category CHECK (NOT active OR removed_category IS NULL);
-- An owner category names the owner who cancelled (system values are removed_by NULL or the revising owner).
ALTER TABLE bill_lines DROP CONSTRAINT IF EXISTS bill_lines_owner_category_has_actor;
ALTER TABLE bill_lines ADD CONSTRAINT bill_lines_owner_category_has_actor CHECK (
  removed_category IS NULL
  OR removed_category NOT IN ('paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other')
  OR removed_by IS NOT NULL
);

-- A request has at most ONE decision line for ever: active, or deliberately
-- cancelled by the owner. Releases by the system, by a revision and by a batch
-- discard are not decisions, so those spots return to the pool or live on in
-- the revision. The 030 active-only index stays.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bill_lines_one_decision_per_request
  ON bill_lines (request_id)
  WHERE active OR removed_category IN ('paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other');

-- ---------------------------------------------------------------------------
-- 5. New tables: submissions, files, messages
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS payment_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id uuid NOT NULL REFERENCES bills(id) ON DELETE RESTRICT,
  comedian_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
  venue_owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  revision smallint NOT NULL CHECK (revision >= 1),
  attempt_no smallint NOT NULL CHECK (attempt_no >= 1),
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  utr text CHECK (utr IS NULL OR utr ~ '^[0-9]{12}$'),
  verified_utr text CHECK (verified_utr IS NULL OR verified_utr ~ '^[0-9]{12}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  file_dup_flag text NOT NULL DEFAULT 'none'
    CHECK (file_dup_flag IN ('none', 'same_bill_earlier', 'same_venue_other_bill', 'other_venue', 'similar_image')),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  decision_reason text,
  amount_received_paise integer CHECK (amount_received_paise IS NULL OR amount_received_paise > 0),
  idempotency_key uuid NOT NULL UNIQUE,
  is_demo boolean NOT NULL DEFAULT false,
  UNIQUE (bill_id, attempt_no),
  CONSTRAINT payment_submissions_decided_fields CHECK (
    status = 'pending' OR (decided_at IS NOT NULL AND decided_by IS NOT NULL)
  ),
  CONSTRAINT payment_submissions_pending_undecided CHECK (
    status <> 'pending'
    OR (decided_at IS NULL AND decided_by IS NULL AND amount_received_paise IS NULL AND verified_utr IS NULL)
  ),
  CONSTRAINT payment_submissions_accept_amount CHECK (
    status <> 'accepted' OR amount_received_paise = amount_paise
  ),
  CONSTRAINT payment_submissions_reject_reason CHECK (
    status <> 'rejected' OR COALESCE(char_length(btrim(decision_reason)), 0) >= 5
  ),
  CONSTRAINT payment_submissions_decided_by_owner CHECK (
    decided_by IS NULL OR decided_by = venue_owner_id
  )
);

-- One pending submission per bill.
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_submissions_one_pending
  ON payment_submissions (bill_id) WHERE status = 'pending';
-- A UTR is used once per venue among pending and accepted submissions; a rejected
-- one frees it (the same bill may retry it through the function, Step 5).
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_submissions_utr_per_venue
  ON payment_submissions (venue_id, utr) WHERE utr IS NOT NULL AND status IN ('pending', 'accepted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_submissions_verified_utr_per_venue
  ON payment_submissions (venue_id, verified_utr) WHERE verified_utr IS NOT NULL AND status = 'accepted';
CREATE INDEX IF NOT EXISTS idx_payment_submissions_bill ON payment_submissions (bill_id);
CREATE INDEX IF NOT EXISTS idx_payment_submissions_owner ON payment_submissions (venue_owner_id, status);

CREATE TABLE IF NOT EXISTS submission_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL REFERENCES payment_submissions(id) ON DELETE RESTRICT,
  storage_path text NOT NULL UNIQUE,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  phash text,
  mime text NOT NULL,
  byte_size integer NOT NULL CHECK (byte_size > 0),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_submission_files_submission ON submission_files (submission_id);
CREATE INDEX IF NOT EXISTS idx_submission_files_sha256 ON submission_files (sha256);

CREATE TABLE IF NOT EXISTS bill_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id uuid NOT NULL REFERENCES bills(id) ON DELETE RESTRICT,
  root_bill_id uuid NOT NULL REFERENCES bills(id) ON DELETE RESTRICT,
  revision smallint NOT NULL CHECK (revision >= 1),
  submission_id uuid REFERENCES payment_submissions(id) ON DELETE RESTRICT,
  author_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  author_role text NOT NULL CHECK (author_role IN ('comedian', 'owner')),
  kind text NOT NULL CHECK (kind IN ('review_request', 'owner_reply', 'reject_reason', 'revision_note')),
  body text NOT NULL,
  -- The retention purge blanks the text and stamps this; nothing else ever changes.
  body_purged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bill_messages_body_length CHECK (
    body_purged_at IS NOT NULL OR char_length(btrim(body)) BETWEEN 5 AND 1000
  ),
  CONSTRAINT bill_messages_kind_matches_role CHECK (
    (author_role = 'comedian' AND kind = 'review_request')
    OR (author_role = 'owner' AND kind IN ('owner_reply', 'reject_reason', 'revision_note'))
  )
);
CREATE INDEX IF NOT EXISTS idx_bill_messages_bill ON bill_messages (bill_id, created_at);
CREATE INDEX IF NOT EXISTS idx_bill_messages_root ON bill_messages (root_bill_id, created_at);

-- ---------------------------------------------------------------------------
-- 6. billing_events: more actions and columns; demo flag from batch or venue too
-- ---------------------------------------------------------------------------

-- Drop whichever CHECK carries the action list (its generated name is not assumed).
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.billing_events'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%payment_captured%'
  LOOP
    EXECUTE format('ALTER TABLE billing_events DROP CONSTRAINT %I', c.conname);
  END LOOP;
END;
$$;

ALTER TABLE billing_events ADD CONSTRAINT billing_events_action_check CHECK (action IN (
  -- 030 (the Razorpay-era names stay valid; bill_cleared_offline, bill_waived, bill_reopened, bill_voided are reused)
  'payment_captured', 'payment_refunded', 'payment_flagged',
  'bill_cleared_offline', 'bill_waived', 'bill_reopened', 'bill_voided',
  -- manual-UPI flow
  'bill_sent', 'line_cancelled', 'line_restored', 'line_released_by_system',
  'review_requested', 'review_answered', 'bill_revised',
  'payment_submitted', 'payment_accepted', 'payment_rejected',
  'bill_closed_by_admin', 'proof_viewed_by_admin', 'proof_files_deleted',
  'payee_changed', 'escalation_requested', 'utr_setting_changed',
  'owner_nudged', 'window_unlocked', 'batch_opened', 'batch_discarded',
  'account_deactivated'
));

ALTER TABLE billing_events
  ADD COLUMN IF NOT EXISTS utr text CHECK (utr IS NULL OR utr ~ '^[0-9]{12}$'),
  ADD COLUMN IF NOT EXISTS payee_upi text,
  ADD COLUMN IF NOT EXISTS revision smallint,
  ADD COLUMN IF NOT EXISTS file_sha256 text[],
  ADD COLUMN IF NOT EXISTS batch_id uuid,
  -- Added beyond the spec's list: the spec says audit rows record "confirmed_typed" (Y4) and a
  -- cancelled-fee event must say WHICH line.
  ADD COLUMN IF NOT EXISTS confirmed_typed boolean,
  ADD COLUMN IF NOT EXISTS line_id uuid;

CREATE INDEX IF NOT EXISTS idx_billing_events_batch ON billing_events (batch_id) WHERE batch_id IS NOT NULL;

-- Replaced: a demo event is one of a demo bill, a demo batch, or a 'TEST – ' venue.
-- (An account_deactivated event has none of these, so its row stays; Step 10 decides.)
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
    false
  );
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Guards: bills
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_bills_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  parent bills%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT OLD.is_demo THEN
      RAISE EXCEPTION 'A real bill cannot be deleted (%).', OLD.bill_number;
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'A bill must be created as a draft.';
    END IF;
    IF NEW.supersedes_bill_id IS NULL THEN
      NEW.revision := 1;
      NEW.root_bill_id := NEW.id;
    ELSE
      SELECT * INTO parent FROM bills WHERE id = NEW.supersedes_bill_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'The bill being revised does not exist.';
      END IF;
      IF parent.venue_id IS DISTINCT FROM NEW.venue_id
         OR parent.comedian_id IS DISTINCT FROM NEW.comedian_id
         OR parent.venue_owner_id IS DISTINCT FROM NEW.venue_owner_id
         OR parent.batch_id IS DISTINCT FROM NEW.batch_id THEN
        RAISE EXCEPTION 'A revision must keep the venue, comedian, owner and batch of the bill it replaces.';
      END IF;
      NEW.revision := parent.revision + 1;
      NEW.root_bill_id := parent.root_bill_id;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE. Identity never changes, from creation on.
  IF (NEW.id, NEW.bill_number, NEW.mode, NEW.is_demo, NEW.venue_id, NEW.venue_owner_id, NEW.comedian_id,
      NEW.week_start, NEW.venue_name, NEW.comedian_name, NEW.generated_at, NEW.supersedes_bill_id,
      NEW.root_bill_id, NEW.batch_id)
     IS DISTINCT FROM
     (OLD.id, OLD.bill_number, OLD.mode, OLD.is_demo, OLD.venue_id, OLD.venue_owner_id, OLD.comedian_id,
      OLD.week_start, OLD.venue_name, OLD.comedian_name, OLD.generated_at, OLD.supersedes_bill_id,
      OLD.root_bill_id, OLD.batch_id) THEN
    RAISE EXCEPTION 'The identity of a bill (number, venue, comedian, batch, revision chain, names, mode, demo flag) cannot change (%).', OLD.bill_number;
  END IF;

  -- A settled or replaced bill is frozen; only the review flag may change (the
  -- source-change trigger sets it and must never fail the write that fired it).
  -- Reopening is a status change and goes through the whitelist below.
  IF NEW.status = OLD.status
     AND OLD.status IN ('accepted', 'waived', 'paid_offline', 'closed_by_admin', 'superseded', 'void', 'paid', 'refunded') THEN
    IF (to_jsonb(NEW) - 'needs_review' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'needs_review' - 'updated_at') THEN
      RAISE EXCEPTION 'A % bill is frozen and cannot change (%).', OLD.status, OLD.bill_number;
    END IF;
  END IF;

  -- Once a bill has been sent, its money, payee and rule snapshots are frozen for good.
  -- (due_at is not frozen: a reopen restarts the due date.)
  IF OLD.sent_at IS NOT NULL THEN
    IF NEW.amount_due_paise IS DISTINCT FROM OLD.amount_due_paise
       OR NEW.commission_bps IS DISTINCT FROM OLD.commission_bps
       OR NEW.fee_share_bps IS DISTINCT FROM OLD.fee_share_bps
       OR NEW.commission_paise IS DISTINCT FROM OLD.commission_paise
       OR NEW.fee_share_paise IS DISTINCT FROM OLD.fee_share_paise
       OR NEW.venue_net_paise IS DISTINCT FROM OLD.venue_net_paise
       OR NEW.payment_mode IS DISTINCT FROM OLD.payment_mode
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
       OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
       OR NEW.payee_upi_snapshot IS DISTINCT FROM OLD.payee_upi_snapshot
       OR NEW.payee_name_snapshot IS DISTINCT FROM OLD.payee_name_snapshot
       OR NEW.revision IS DISTINCT FROM OLD.revision
       OR NEW.utr_required_snapshot IS DISTINCT FROM OLD.utr_required_snapshot
       OR NEW.due_days_snapshot IS DISTINCT FROM OLD.due_days_snapshot
       OR NEW.covers_from IS DISTINCT FROM OLD.covers_from
       OR NEW.covers_to IS DISTINCT FROM OLD.covers_to THEN
      RAISE EXCEPTION 'The money, payee and rule fields of a sent bill are frozen and cannot change (%).', OLD.bill_number;
    END IF;
  END IF;

  -- Nobody but the bill's own venue owner can ever be recorded as having accepted it.
  IF NEW.accepted_by IS NOT NULL AND NEW.accepted_by <> NEW.venue_owner_id THEN
    RAISE EXCEPTION 'accepted_by can only be the venue owner of the bill (%).', OLD.bill_number;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    -- The transition whitelist (spec section 4). Anything else raises.
    IF NOT EXISTS (
      SELECT 1
        FROM (VALUES
          ('draft', 'sent'), ('draft', 'void'),
          ('sent', 'review_requested'), ('sent', 'submitted'), ('sent', 'superseded'),
          ('sent', 'waived'), ('sent', 'paid_offline'), ('sent', 'closed_by_admin'),
          ('review_requested', 'sent'), ('review_requested', 'superseded'),
          ('review_requested', 'waived'), ('review_requested', 'paid_offline'),
          ('review_requested', 'closed_by_admin'),
          ('submitted', 'accepted'), ('submitted', 'rejected'), ('submitted', 'closed_by_admin'),
          ('rejected', 'submitted'), ('rejected', 'review_requested'), ('rejected', 'superseded'),
          ('rejected', 'waived'), ('rejected', 'paid_offline'), ('rejected', 'closed_by_admin'),
          ('accepted', 'sent'), ('waived', 'sent'), ('paid_offline', 'sent'), ('closed_by_admin', 'sent')
        ) AS t(f, t)
       WHERE t.f = OLD.status::text AND t.t = NEW.status::text
    ) THEN
      RAISE EXCEPTION 'A bill cannot move from % to % (%).', OLD.status, NEW.status, OLD.bill_number;
    END IF;

    NEW.status_changed_at := now();

    IF OLD.status = 'draft' AND NEW.status = 'sent' AND NEW.payment_mode IS DISTINCT FROM 'offline' THEN
      RAISE EXCEPTION 'A bill is sent with payment_mode offline (payments happen outside the app).';
    END IF;

    -- Rule 5 and its second lock: a bill becomes accepted only with the venue owner's
    -- own accepted submission for this revision, decided after the bill was submitted.
    IF NEW.status = 'accepted' THEN
      IF NOT EXISTS (
        SELECT 1 FROM payment_submissions s
         WHERE s.bill_id = NEW.id
           AND s.status = 'accepted'
           AND s.decided_by = NEW.venue_owner_id
           AND s.revision = NEW.revision
           AND s.decided_at >= OLD.status_changed_at
      ) THEN
        RAISE EXCEPTION 'A bill can only be accepted through its venue owner''s accepted payment submission (%).', OLD.bill_number;
      END IF;
    END IF;

    IF NEW.status = 'submitted' THEN
      IF NOT EXISTS (
        SELECT 1 FROM payment_submissions s
         WHERE s.bill_id = NEW.id AND s.status = 'pending' AND s.revision = NEW.revision
      ) THEN
        RAISE EXCEPTION 'A bill can only be submitted with a pending payment submission (%).', OLD.bill_number;
      END IF;
    END IF;

    IF OLD.status = 'submitted' AND NEW.status = 'rejected' THEN
      IF NOT EXISTS (
        SELECT 1 FROM payment_submissions s
         WHERE s.bill_id = NEW.id
           AND s.status = 'rejected'
           AND s.decided_by = NEW.venue_owner_id
           AND s.decided_at >= OLD.status_changed_at
      ) THEN
        RAISE EXCEPTION 'A bill can only be rejected after its venue owner rejected the submission (%).', OLD.bill_number;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- A bill may only become 'superseded' in a transaction that also creates its
-- replacement: checked at commit, so the order inside the function does not matter.
CREATE OR REPLACE FUNCTION billing_superseded_needs_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bills r WHERE r.supersedes_bill_id = NEW.id) THEN
    RAISE EXCEPTION 'A bill can only be superseded by creating its revision (%).', NEW.bill_number;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_bills_superseded_needs_revision ON bills;
CREATE CONSTRAINT TRIGGER trg_bills_superseded_needs_revision
  AFTER UPDATE OF status ON bills
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status = 'superseded' AND OLD.status IS DISTINCT FROM 'superseded')
  EXECUTE FUNCTION billing_superseded_needs_revision();

-- ---------------------------------------------------------------------------
-- 8. Guards: bill lines (two controlled exceptions)
-- ---------------------------------------------------------------------------

-- Controlled exceptions, both only inside the later SQL functions that set
-- billing.line_op for their own transaction:
--   'restore'  billing_restore_line: re-activate an OWNER-cancelled line of a DRAFT bill.
--   'revise'   billing_revise_bill: release lines of the bill being replaced, and
--              re-point an owner-cancelled line to 'superseded' so the revision can
--              carry it forward or add the fee back (Y8). New lines marked
--              reinstated exist only under 'revise'.
-- (The "one reinstatement per fee" and "3 revisions per chain" limits are
-- enforced by billing_revise_bill in Step 7.)
CREATE OR REPLACE FUNCTION billing_lines_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_status bill_status_enum;
  v_demo boolean;
  v_op text := COALESCE(current_setting('billing.line_op', true), '');
  v_owner_cats text[] := ARRAY['paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT status INTO v_status FROM bills WHERE id = NEW.bill_id;
    IF v_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'Lines can only be added to a draft bill.';
    END IF;
    IF NEW.reinstated AND v_op <> 'revise' THEN
      RAISE EXCEPTION 'A reinstated line can only be created by a revision.';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    SELECT is_demo INTO v_demo FROM bills WHERE id = OLD.bill_id;
    IF NOT COALESCE(v_demo, false) THEN
      RAISE EXCEPTION 'A line of a real bill cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE. The source-change trigger may stamp source_changed_at on any line.
  IF (to_jsonb(NEW) - 'source_changed_at') = (to_jsonb(OLD) - 'source_changed_at') THEN
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.bill_id, NEW.request_id, NEW.show_id, NEW.venue_name, NEW.show_date,
      NEW.start_time, NEW.end_time, NEW.spot_type, NEW.label, NEW.amount_paise, NEW.created_at, NEW.reinstated)
     IS DISTINCT FROM
     (OLD.id, OLD.bill_id, OLD.request_id, OLD.show_id, OLD.venue_name, OLD.show_date,
      OLD.start_time, OLD.end_time, OLD.spot_type, OLD.label, OLD.amount_paise, OLD.created_at, OLD.reinstated) THEN
    RAISE EXCEPTION 'The snapshot fields of a bill line cannot change.';
  END IF;

  SELECT status INTO v_status FROM bills WHERE id = OLD.bill_id;

  IF OLD.active AND NOT NEW.active THEN
    -- Removing a line: free on a draft, otherwise only through a revision of the bill.
    IF v_status IS DISTINCT FROM 'draft' AND v_status IS DISTINCT FROM 'superseded' AND v_op <> 'revise' THEN
      RAISE EXCEPTION 'The lines of a sent bill change only through a revision.';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT OLD.active AND NEW.active THEN
    IF v_op <> 'restore'
       OR v_status IS DISTINCT FROM 'draft'
       OR OLD.removed_category IS NULL
       OR NOT (OLD.removed_category = ANY (v_owner_cats))
       OR NEW.removed_at IS NOT NULL OR NEW.removed_by IS NOT NULL
       OR NEW.removed_reason IS NOT NULL OR NEW.removed_category IS NOT NULL THEN
      RAISE EXCEPTION 'A removed bill line cannot be re-activated (only the owner can restore a fee they cancelled on a draft).';
    END IF;
    RETURN NEW;
  END IF;

  -- The removal fields of a line that stays as it is never change, with one exception.
  IF (NEW.removed_at, NEW.removed_by, NEW.removed_reason, NEW.removed_category)
     IS DISTINCT FROM
     (OLD.removed_at, OLD.removed_by, OLD.removed_reason, OLD.removed_category) THEN
    IF NOT OLD.active AND NOT NEW.active
       AND v_op = 'revise'
       AND OLD.removed_category = ANY (v_owner_cats)
       AND NEW.removed_category = 'superseded'
       AND NEW.removed_at IS NOT DISTINCT FROM OLD.removed_at
       AND NEW.removed_by IS NOT DISTINCT FROM OLD.removed_by
       AND NEW.removed_reason IS NOT DISTINCT FROM OLD.removed_reason THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'The removal details of a bill line cannot change.';
  END IF;

  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Guards: submissions, files, messages
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION billing_submissions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT OLD.is_demo THEN
      RAISE EXCEPTION 'A payment submission of a real bill cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;

  SELECT * INTO b FROM bills WHERE id = NEW.bill_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A payment submission needs an existing bill.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF b.status NOT IN ('sent', 'rejected') THEN
      RAISE EXCEPTION 'A payment can only be submitted for a sent or rejected bill.';
    END IF;
    IF NEW.comedian_id <> b.comedian_id OR NEW.venue_id <> b.venue_id OR NEW.venue_owner_id <> b.venue_owner_id
       OR NEW.amount_paise <> b.amount_due_paise OR NEW.revision <> b.revision THEN
      RAISE EXCEPTION 'A payment submission must match its bill (comedian, venue, owner, revision and exact amount).';
    END IF;
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'A payment submission is created pending.';
    END IF;
    NEW.is_demo := b.is_demo;
    RETURN NEW;
  END IF;

  -- UPDATE. What was submitted never changes.
  IF (NEW.id, NEW.bill_id, NEW.comedian_id, NEW.venue_id, NEW.venue_owner_id, NEW.revision, NEW.attempt_no,
      NEW.amount_paise, NEW.utr, NEW.file_dup_flag, NEW.submitted_at, NEW.idempotency_key, NEW.is_demo)
     IS DISTINCT FROM
     (OLD.id, OLD.bill_id, OLD.comedian_id, OLD.venue_id, OLD.venue_owner_id, OLD.revision, OLD.attempt_no,
      OLD.amount_paise, OLD.utr, OLD.file_dup_flag, OLD.submitted_at, OLD.idempotency_key, OLD.is_demo) THEN
    RAISE EXCEPTION 'A payment submission (amount, UTR, files, submitter) cannot change.';
  END IF;

  -- A decision is write-once.
  IF OLD.status <> 'pending' THEN
    IF (NEW.status, NEW.decided_at, NEW.decided_by, NEW.decision_reason, NEW.amount_received_paise, NEW.verified_utr)
       IS DISTINCT FROM
       (OLD.status, OLD.decided_at, OLD.decided_by, OLD.decision_reason, OLD.amount_received_paise, OLD.verified_utr) THEN
      RAISE EXCEPTION 'A decided payment submission cannot change.';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status <> 'pending' THEN
    -- Only the bill's own venue owner decides, and only while the bill is submitted.
    IF b.status <> 'submitted' THEN
      RAISE EXCEPTION 'A submission can only be decided while its bill is submitted.';
    END IF;
    IF NEW.decided_by IS DISTINCT FROM b.venue_owner_id THEN
      RAISE EXCEPTION 'Only the venue owner of the bill can decide a payment submission.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION billing_files_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  s payment_submissions%ROWTYPE;
  v_max smallint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO s FROM payment_submissions WHERE id = OLD.submission_id;
    IF NOT FOUND OR NOT s.is_demo THEN
      RAISE EXCEPTION 'A payment file record of a real bill cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT * INTO s FROM payment_submissions WHERE id = NEW.submission_id;
    IF NOT FOUND OR s.status <> 'pending' THEN
      RAISE EXCEPTION 'Files can only be added to a pending payment submission.';
    END IF;
    IF NEW.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'A file is created live.';
    END IF;
    SELECT COALESCE((SELECT max_files_per_submission FROM billing_settings LIMIT 1), 3) INTO v_max;
    IF (SELECT count(*) FROM submission_files f WHERE f.submission_id = NEW.submission_id AND f.deleted_at IS NULL) >= v_max THEN
      RAISE EXCEPTION 'A payment submission holds at most % files.', v_max;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only the retention purge may stamp deleted_at, once.
  IF (to_jsonb(NEW) - 'deleted_at') IS DISTINCT FROM (to_jsonb(OLD) - 'deleted_at') THEN
    RAISE EXCEPTION 'A payment file record cannot change.';
  END IF;
  IF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    IF OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NULL
       OR COALESCE(current_setting('billing.purge', true), '') <> 'on' THEN
      RAISE EXCEPTION 'A payment file can only be marked deleted by the retention purge.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION billing_messages_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  b bills%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO b FROM bills WHERE id = OLD.bill_id;
    IF NOT FOUND OR NOT b.is_demo THEN
      RAISE EXCEPTION 'A bill message of a real bill cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT * INTO b FROM bills WHERE id = NEW.bill_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'A message needs an existing bill.';
    END IF;
    IF b.status = 'draft' THEN
      RAISE EXCEPTION 'A draft bill has no messages.';
    END IF;
    IF NEW.root_bill_id IS DISTINCT FROM b.root_bill_id OR NEW.revision IS DISTINCT FROM b.revision THEN
      RAISE EXCEPTION 'A message must carry its bill''s revision chain and revision.';
    END IF;
    IF (NEW.author_role = 'comedian' AND NEW.author_id IS DISTINCT FROM b.comedian_id)
       OR (NEW.author_role = 'owner' AND NEW.author_id IS DISTINCT FROM b.venue_owner_id) THEN
      RAISE EXCEPTION 'A message can only be written by the comedian or the venue owner of the bill.';
    END IF;
    IF NEW.body_purged_at IS NOT NULL THEN
      RAISE EXCEPTION 'A message is created with its text.';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: immutable, except that the retention purge blanks the text once.
  IF (to_jsonb(NEW) - 'body' - 'body_purged_at') IS DISTINCT FROM (to_jsonb(OLD) - 'body' - 'body_purged_at') THEN
    RAISE EXCEPTION 'A bill message cannot change.';
  END IF;
  IF (NEW.body, NEW.body_purged_at) IS DISTINCT FROM (OLD.body, OLD.body_purged_at) THEN
    IF OLD.body_purged_at IS NOT NULL OR NEW.body_purged_at IS NULL OR btrim(NEW.body) <> ''
       OR COALESCE(current_setting('billing.purge', true), '') <> 'on' THEN
      RAISE EXCEPTION 'A bill message can only be blanked by the retention purge.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_submissions_guard ON payment_submissions;
CREATE TRIGGER trg_payment_submissions_guard BEFORE INSERT OR UPDATE OR DELETE ON payment_submissions
  FOR EACH ROW EXECUTE FUNCTION billing_submissions_guard();

DROP TRIGGER IF EXISTS trg_submission_files_guard ON submission_files;
CREATE TRIGGER trg_submission_files_guard BEFORE INSERT OR UPDATE OR DELETE ON submission_files
  FOR EACH ROW EXECUTE FUNCTION billing_files_guard();

DROP TRIGGER IF EXISTS trg_bill_messages_guard ON bill_messages;
CREATE TRIGGER trg_bill_messages_guard BEFORE INSERT OR UPDATE OR DELETE ON bill_messages
  FOR EACH ROW EXECUTE FUNCTION billing_messages_guard();

-- ---------------------------------------------------------------------------
-- 10. Existing table venue_shows: past-date guard, and the line flag on date/time
-- ---------------------------------------------------------------------------

-- X6 / R49. update_show() accepts any date, so without this an owner could pull a
-- future show into the past and bill its accepted comedians for a show that never
-- happened. Refuses (a) any date or time change of a show that has ended, and
-- (b) moving a show to a moment that has already passed. Cancelling is unaffected.
CREATE OR REPLACE FUNCTION venue_shows_past_date_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NOT venue_show_is_upcoming(OLD.date, OLD.end_time) THEN
    RAISE EXCEPTION 'This show has already ended, so its date and time can no longer be changed.';
  END IF;
  IF NOT venue_show_is_upcoming(NEW.date, NEW.end_time) THEN
    RAISE EXCEPTION 'A show cannot be moved to a date and time that has already passed.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_venue_shows_past_date_guard ON venue_shows;
CREATE TRIGGER trg_venue_shows_past_date_guard
  BEFORE UPDATE OF date, start_time, end_time ON venue_shows
  FOR EACH ROW
  WHEN (OLD.date IS DISTINCT FROM NEW.date
        OR OLD.start_time IS DISTINCT FROM NEW.start_time
        OR OLD.end_time IS DISTINCT FROM NEW.end_time)
  EXECUTE FUNCTION venue_shows_past_date_guard();

-- The 030 flag function already handles venue_shows; it now also fires when the
-- date or a time changes (030 fired only on cancellation).
DROP TRIGGER IF EXISTS trg_venue_shows_flag_billed_line_time ON venue_shows;
CREATE TRIGGER trg_venue_shows_flag_billed_line_time
  AFTER UPDATE OF date, start_time, end_time ON venue_shows
  FOR EACH ROW
  WHEN (OLD.date IS DISTINCT FROM NEW.date
        OR OLD.start_time IS DISTINCT FROM NEW.start_time
        OR OLD.end_time IS DISTINCT FROM NEW.end_time)
  EXECUTE FUNCTION billing_flag_line_source_changed();

-- ---------------------------------------------------------------------------
-- 11. Row-level security, policies and grants (new tables)
-- ---------------------------------------------------------------------------

ALTER TABLE billing_batches         ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_window_unlocks  ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_submissions     ENABLE ROW LEVEL SECURITY;
ALTER TABLE submission_files        ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_messages           ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON billing_batches, billing_window_unlocks, payment_submissions, submission_files, bill_messages
  FROM PUBLIC, anon, authenticated;

-- Read-only client access, limited by policy to the two parties of a bill.
-- Column grants keep internals out of reach: the duplicate flag and idempotency
-- key of a submission, and the storage path and hashes of a file, are served by
-- the API only (the proof bucket has no storage policies in any case).
GRANT SELECT ON billing_batches, bill_messages TO authenticated;
GRANT SELECT (id, bill_id, comedian_id, venue_id, venue_owner_id, revision, attempt_no, amount_paise, utr,
              verified_utr, status, submitted_at, decided_at, decided_by, decision_reason, amount_received_paise)
  ON payment_submissions TO authenticated;
GRANT SELECT (id, submission_id, mime, byte_size, width, height, created_at, deleted_at)
  ON submission_files TO authenticated;

-- A batch is visible only to the owner who opened it (the open function checks they own the venue).
DROP POLICY IF EXISTS billing_batches_read_own ON billing_batches;
CREATE POLICY billing_batches_read_own ON billing_batches FOR SELECT TO authenticated
  USING (created_by = auth.uid());

DROP POLICY IF EXISTS payment_submissions_read_own ON payment_submissions;
CREATE POLICY payment_submissions_read_own ON payment_submissions FOR SELECT TO authenticated
  USING (comedian_id = auth.uid() OR venue_owner_id = auth.uid());

DROP POLICY IF EXISTS submission_files_read_own ON submission_files;
CREATE POLICY submission_files_read_own ON submission_files FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM payment_submissions s
    WHERE s.id = submission_files.submission_id
      AND (s.comedian_id = auth.uid() OR s.venue_owner_id = auth.uid())
  ));

-- A comedian never sees the messages of a draft bill (a draft has none, and the guard enforces it).
DROP POLICY IF EXISTS bill_messages_read_own ON bill_messages;
CREATE POLICY bill_messages_read_own ON bill_messages FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM bills b
    WHERE b.id = bill_messages.bill_id
      AND (b.venue_owner_id = auth.uid() OR (b.comedian_id = auth.uid() AND b.status <> 'draft'))
  ));

-- billing_window_unlocks gets NO policy and no grant: no client access.

GRANT SELECT, INSERT, UPDATE, DELETE ON billing_batches, billing_window_unlocks, payment_submissions,
      submission_files, bill_messages TO service_role;
REVOKE TRUNCATE ON billing_batches, billing_window_unlocks, payment_submissions,
      submission_files, bill_messages FROM service_role;

-- Every function here is a trigger function (or a deferred constraint check).
REVOKE ALL ON FUNCTION billing_batches_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_bills_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_superseded_needs_revision() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_lines_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_submissions_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_files_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_messages_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION billing_events_set_demo() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION venue_shows_past_date_guard() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION billing_batches_guard() TO service_role;
GRANT EXECUTE ON FUNCTION billing_bills_guard() TO service_role;
GRANT EXECUTE ON FUNCTION billing_superseded_needs_revision() TO service_role;
GRANT EXECUTE ON FUNCTION billing_lines_guard() TO service_role;
GRANT EXECUTE ON FUNCTION billing_submissions_guard() TO service_role;
GRANT EXECUTE ON FUNCTION billing_files_guard() TO service_role;
GRANT EXECUTE ON FUNCTION billing_messages_guard() TO service_role;
GRANT EXECUTE ON FUNCTION billing_events_set_demo() TO service_role;
GRANT EXECUTE ON FUNCTION venue_shows_past_date_guard() TO service_role;

-- ---------------------------------------------------------------------------
-- 12. Abort the whole migration if access, guards or indexes are wrong
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  new_tbls text[] := ARRAY['billing_batches', 'billing_window_unlocks', 'payment_submissions',
                           'submission_files', 'bill_messages'];
  fns regprocedure[] := ARRAY[
    'billing_batches_guard()', 'billing_bills_guard()', 'billing_superseded_needs_revision()',
    'billing_lines_guard()', 'billing_submissions_guard()', 'billing_files_guard()',
    'billing_messages_guard()', 'billing_events_set_demo()', 'venue_shows_past_date_guard()'
  ]::regprocedure[];
  trgs text[] := ARRAY[
    'trg_billing_batches_guard', 'trg_bills_guard', 'trg_bills_superseded_needs_revision',
    'trg_bill_lines_guard', 'trg_payment_submissions_guard', 'trg_submission_files_guard',
    'trg_bill_messages_guard', 'trg_venue_shows_past_date_guard', 'trg_venue_shows_flag_billed_line_time'
  ];
  idxs text[] := ARRAY[
    'idx_billing_batches_one_open_per_venue', 'idx_bills_one_per_batch_comedian',
    'idx_bill_lines_one_decision_per_request', 'idx_payment_submissions_one_pending',
    'idx_payment_submissions_utr_per_venue', 'idx_payment_submissions_verified_utr_per_venue'
  ];
  t text;
  r text;
  p text;
  f regprocedure;
  bad text := '';
BEGIN
  FOREACH t IN ARRAY new_tbls LOOP
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = ('public.' || t)::regclass) THEN
      bad := bad || ' [rls off: ' || t || ']';
    END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) THEN
          bad := bad || ' [' || r || ' has ' || p || ' on ' || t || ']';
        END IF;
      END LOOP;
    END LOOP;
    IF has_table_privilege('anon', 'public.' || t, 'SELECT') THEN
      bad := bad || ' [anon can read ' || t || ']';
    END IF;
    IF NOT (has_table_privilege('service_role', 'public.' || t, 'SELECT')
            AND has_table_privilege('service_role', 'public.' || t, 'INSERT')
            AND has_table_privilege('service_role', 'public.' || t, 'UPDATE')
            AND has_table_privilege('service_role', 'public.' || t, 'DELETE')) THEN
      bad := bad || ' [service_role lacks access to ' || t || ']';
    END IF;
    IF has_table_privilege('service_role', 'public.' || t, 'TRUNCATE') THEN
      bad := bad || ' [service_role can TRUNCATE ' || t || ']';
    END IF;
  END LOOP;

  -- Client reads: window unlocks none; the others only through the policies above.
  IF has_table_privilege('authenticated', 'public.billing_window_unlocks', 'SELECT') THEN
    bad := bad || ' [authenticated can read billing_window_unlocks]';
  END IF;
  IF has_table_privilege('authenticated', 'public.submission_files', 'SELECT')
     AND has_column_privilege('authenticated', 'public.submission_files', 'storage_path', 'SELECT') THEN
    bad := bad || ' [authenticated can read submission_files.storage_path]';
  END IF;
  IF has_column_privilege('authenticated', 'public.payment_submissions', 'file_dup_flag', 'SELECT')
     OR has_column_privilege('authenticated', 'public.payment_submissions', 'idempotency_key', 'SELECT') THEN
    bad := bad || ' [authenticated can read hidden payment_submissions columns]';
  END IF;

  FOREACH f IN ARRAY fns LOOP
    IF has_function_privilege('anon', f, 'EXECUTE')
       OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      bad := bad || ' [function grants wrong: ' || f::text || ']';
    END IF;
  END LOOP;

  FOREACH t IN ARRAY trgs LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = t AND NOT tgisinternal AND tgenabled <> 'D') THEN
      bad := bad || ' [trigger missing or disabled: ' || t || ']';
    END IF;
  END LOOP;

  FOREACH t IN ARRAY idxs LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      bad := bad || ' [index missing: ' || t || ']';
    END IF;
  END LOOP;

  IF to_regclass('public.idx_bills_one_live_per_week') IS NOT NULL THEN
    bad := bad || ' [old one-bill-per-week index still exists]';
  END IF;
  IF (SELECT a.attnotnull FROM pg_attribute a
       WHERE a.attrelid = 'public.bills'::regclass AND a.attname = 'week_start') THEN
    bad := bad || ' [bills.week_start is still NOT NULL]';
  END IF;

  IF (SELECT count(*) FROM billing_settings) <> 1 THEN
    bad := bad || ' [billing_settings must hold exactly one row]';
  END IF;
  IF (SELECT billing_enabled FROM billing_settings LIMIT 1) THEN
    bad := bad || ' [billing must still be OFF]';
  END IF;

  IF bad <> '' THEN
    RAISE EXCEPTION 'Manual payments schema is wrong:%', bad;
  END IF;
END;
$$;

COMMIT;

-- CHECKS to run after applying (read-only; each should return what is stated):
--   select count(*) from bills;                                  -- 0 (nothing was created)
--   select billing_enabled from billing_settings;                -- false
--   select tgname, tgenabled from pg_trigger
--    where tgname in ('trg_bills_guard','trg_bill_lines_guard','trg_venue_shows_past_date_guard',
--                     'trg_venue_shows_flag_billed_line_time','trg_bills_superseded_needs_revision')
--      and not tgisinternal;                                     -- 5 rows, tgenabled = 'O'
--   select indexname from pg_indexes where indexname in
--     ('idx_bills_one_live_per_week','idx_bills_one_per_batch_comedian',
--      'idx_bill_lines_one_decision_per_request');               -- 2 rows; the "week" one is gone
