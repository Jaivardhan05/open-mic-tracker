-- Migration: new bill statuses for the manual-UPI payment flow.
-- Apply manually against Supabase AFTER 030_billing_foundation.sql and BEFORE 031b.
-- See specs/payments-manual-upi.md (section 5, "031a").
--
-- Why this is its own file: Postgres will not let a NEW enum value be USED in
-- the transaction that adds it. 031b uses these values in CHECK constraints and
-- in the bill guard, so they must be committed first. Run this file on its own,
-- then run the check below, then run 031b.
--
-- It changes no table, no row and no function. It is safe to re-run
-- (ADD VALUE IF NOT EXISTS). 'paid' and 'refunded' stay in the type but are
-- never reached (the 031b guard has no transition into them).
--
-- Deliberately NOT wrapped in BEGIN/COMMIT.

ALTER TYPE bill_status_enum ADD VALUE IF NOT EXISTS 'review_requested';
ALTER TYPE bill_status_enum ADD VALUE IF NOT EXISTS 'submitted';
ALTER TYPE bill_status_enum ADD VALUE IF NOT EXISTS 'accepted';
ALTER TYPE bill_status_enum ADD VALUE IF NOT EXISTS 'rejected';
ALTER TYPE bill_status_enum ADD VALUE IF NOT EXISTS 'superseded';
ALTER TYPE bill_status_enum ADD VALUE IF NOT EXISTS 'closed_by_admin';

-- CHECK (run separately after applying; expect exactly these 13 values, in this order):
--   select enumlabel from pg_enum
--    where enumtypid = 'bill_status_enum'::regtype order by enumsortorder;
--   draft, sent, paid, paid_offline, waived, void, refunded,
--   review_requested, submitted, accepted, rejected, superseded, closed_by_admin
