export interface Venue {
  id: string;
  name: string;
  address: string;
  city: string;
  photos: string[];
  description: string;
  instagram_url?: string | null;
  x_url?: string | null;
  maps_url?: string | null;
  contact_email?: string | null;
  contact_phone?: string | null;
  /** Whole hours (0 to 12) before a show starts up to which an accepted spot may be cancelled. Only on GET /api/venues/:id. */
  cancel_cutoff_hours?: number;
}

export interface Show {
  id: string;
  venue_id: string;
  date: string;
  start_time: string;
  end_time: string;
  spot_type: 'busking' | 'non_busking';
  total_spots: number;
  available_spots: number;
  charge: number;
}

export type BookingStatus =
  | 'awaiting_confirmation'
  | 'confirmed_awaiting_comedian'
  | 'confirmed_paid'
  | 'declined_by_comedian'
  | 'cancelled_by_comedian';

export type PaymentStatus = 'pending' | 'confirmed' | 'refunded' | 'failed';

export interface Booking {
  id: string;
  comedian_id: string;
  show_id: string;
  slots_booked: number;
  booking_status: BookingStatus;
  payment_status: PaymentStatus;
  booked_at: string;
  show: Show;
  venue: Venue;
}

export interface AdminVenue {
  id: string;
  name: string;
  address: string;
  city: string;
  admin_approved: boolean;
  is_hidden: boolean;
  hidden_reason: string | null;
}

/** Stored on venues.review_status (migration 018). */
export type VenueReviewStatus = 'pending' | 'approved' | 'changes_requested' | 'rejected';

/**
 * The six statuses an admin sees at a glance: the review status plus the two
 * overlay flags. Each venue has exactly one: suspended wins; hidden is the
 * primary status only for an approved venue (a hidden venue that is still
 * pending/changes-requested/rejected keeps its review status so it never
 * drops out of the review queue); otherwise the review status.
 * See specs/admin-venue-management.md.
 */
export type VenueDisplayStatus =
  | 'pending'
  | 'approved'
  | 'changes_requested'
  | 'rejected'
  | 'hidden'
  | 'suspended';

/** Row of GET /api/admin/manage/venues. No address by design. */
export interface AdminManagedVenue {
  id: string;
  name: string;
  city: string;
  owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  review_status: VenueReviewStatus;
  review_reason: string | null;
  reviewed_at: string | null;
  submitted_at: string;
  is_hidden: boolean;
  hidden_reason: string | null;
  is_suspended: boolean;
  suspension_reason: string | null;
  suspended_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Response of GET /api/admin/manage/venues/:id (Page B). No address by design.
 * hidden_at / hidden_by_name are null for venues hidden before migration 026.
 */
export interface AdminVenueDetail {
  id: string;
  name: string;
  city: string;
  description: string | null;
  photos: string[];
  instagram_url: string | null;
  x_url: string | null;
  maps_url: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  review_status: VenueReviewStatus;
  review_reason: string | null;
  reviewed_at: string | null;
  reviewed_by_name: string | null;
  submitted_at: string;
  is_hidden: boolean;
  hidden_reason: string | null;
  hidden_at: string | null;
  hidden_by_name: string | null;
  is_suspended: boolean;
  suspension_reason: string | null;
  suspended_at: string | null;
  suspended_by_name: string | null;
  created_at: string;
  updated_at: string;
  /** Hours before a show starts up to which a comedian may cancel an accepted spot (0 to 12, migration 029). Read-only here. */
  cancel_cutoff_hours: number;
  /** Cities the edit form offers (a venue's own city is always accepted unchanged). */
  allowed_cities: string[];
}

/**
 * Response of GET /api/admin/manage/venues/:id/stats (all-time, migration 028).
 * `shows` counts venue_shows (a show has up to 3 spot pools); `requests` are
 * spot requests. `acceptance.excluded` and the "after acceptance" split follow
 * the migration 019 rules: requests cancelled before tracking began are
 * excluded, not guessed. Cancellations by venue include suspension-caused ones.
 */
export interface AdminVenueStats {
  success: true;
  has_owner: boolean;
  shows: { created: number; cancelled: number };
  requests: {
    total: number;
    pending: number;
    accepted: number;
    waitlisted: number;
    cancelled_by_comedian: number;
    cancelled_by_venue: number;
  };
  acceptance: { knowable: number; ever_accepted: number; excluded: number };
  cancelled_after_acceptance: { by_venue: number; by_comedian: number };
}

/** Response of GET /api/admin/manage/venues. */
export interface AdminVenueListResponse {
  /** Venues matching q, status and city, oldest submission first. */
  venues: AdminManagedVenue[];
  /** Per display status, over the venues matching q and city (status ignored). `all` is their sum. */
  counts: Record<'all' | VenueDisplayStatus, number>;
  /** Distinct cities across every venue, sorted; not narrowed by any filter. */
  cities: string[];
}

/**
 * The single definition of a venue's display status, used by apps/api (to
 * filter and count) and apps/web (to render). Suspended wins; hidden is the
 * primary status only for an approved venue; otherwise the review status.
 *
 * This is the one runtime export of @repo/types, so it lives in index.ts
 * itself: a re-export from a sibling file is not visible to Node's ESM loader
 * when the API imports this CommonJS-typed package. Next needs
 * `transpilePackages: ['@repo/types']` (apps/web/next.config.js) to compile it.
 */
export function deriveDisplayStatus(venue: {
  review_status: VenueReviewStatus;
  is_hidden: boolean;
  is_suspended: boolean;
}): VenueDisplayStatus {
  if (venue.is_suspended) return 'suspended';
  if (venue.review_status === 'approved' && venue.is_hidden) return 'hidden';
  return venue.review_status;
}

/** Response of GET /api/venues/mine/status: the owner's own venue state. */
export interface OwnerVenueStatus {
  id: string;
  name: string;
  city: string;
  description: string | null;
  review_status: VenueReviewStatus;
  review_reason: string | null;
  reviewed_at: string | null;
  submitted_at: string;
  is_suspended: boolean;
  suspension_reason: string | null;
  suspended_at: string | null;
  /** Whole hours (0 to 12) before a show starts up to which a comedian may cancel an accepted spot. Copied onto each request at accept. */
  cancel_cutoff_hours: number;
  /** Approved, active and not suspended: may add shows and take requests. */
  can_operate: boolean;
  /** Pending or changes requested: name, city and description are editable. */
  can_edit_details: boolean;
  allowed_cities: string[];
}

export interface VenueNotice {
  id: string;
  venue_id: string | null;
  venue_name: string;
  reason: string;
  created_at: string;
}

export type SpotRequestStatus =
  | 'pending'
  | 'accepted'
  | 'waitlisted'
  | 'cancelled_by_comedian'
  | 'cancelled_by_venue';

export type PoolType = 'busking' | 'non_busking' | 'hosting';

export interface Spot {
  id: string;
  venue_producer_id: string;
  date: string;
  start_time: string;
  end_time: string;
  spot_type: PoolType;
  total_spots: number;
  available_spots: number;
  price: number | null;
  is_cancelled: boolean;
  cancellation_message: string | null;
  created_at: string;
}

// A Show has many Spots: up to one pool row per type (busking/non_busking/
// hosting). `null` means that pool has no active spots. See
// specs/venue-dashboard.md §9. Named VenueShow (not Show) because `Show`
// above is the unrelated legacy comedian-facing entity.
export interface VenueShow {
  id: string;
  venue_producer_id: string;
  date: string;
  start_time: string;
  end_time: string;
  is_cancelled: boolean;
  cancellation_message: string | null;
  created_at: string;
  busking: Spot | null;
  non_busking: Spot | null;
  hosting: Spot | null;
}

export interface SpotRequest {
  id: string;
  spot_id: string;
  comedian_id: string;
  status: SpotRequestStatus;
  venue_message: string | null;
  edit_notice?: string | null;
  edit_notice_at?: string | null;
  /** Set when the comedian is already accepted for another spot in the same show. */
  blocked_by_spot_type?: PoolType | null;
  requested_at: string;
  decided_at: string | null;
  /**
   * Terms locked when the request was accepted (migration 029); null for every
   * other status. Price is in paise (0 = free; null on an accepted request =
   * invalid price, not billed). Only on GET /api/spot-requests/mine.
   */
  price_paise_at_accept?: number | null;
  cancel_cutoff_hours_at_accept?: number | null;
  /** ISO instant after which the comedian can no longer cancel this accepted spot; null unless accepted. */
  cancel_by?: string | null;
  /** The venue's cutoff right now: what would be locked if this request were accepted today. */
  venue_cancel_cutoff_hours?: number | null;
  spot?: Spot;
  venue_id?: string | null;
  venue_name?: string;
  comedian_name?: string;
}

// ---------------------------------------------------------------------------
// Billing (migrations 030 and 031a to 031c). TYPES ONLY: this package has exactly one runtime
// export for the API (deriveDisplayStatus) and must not gain another here.
// All money is integer paise; timestamps are ISO strings. These mirror the
// database rows; later steps decide which fields each API route returns.
// ---------------------------------------------------------------------------

export type BillStatus =
  | 'draft'
  | 'sent'
  | 'paid'
  | 'paid_offline'
  | 'waived'
  | 'void'
  | 'refunded'
  // Manual-UPI flow (031a). 'paid' and 'refunded' stay in the type but are never reached.
  | 'review_requested'
  | 'submitted'
  | 'accepted'
  | 'rejected'
  | 'superseded'
  | 'closed_by_admin';

/** Which Razorpay mode a bill, payment or event belongs to. */
export type BillingMode = 'test' | 'live';

export type DuesPolicy = 'lenient' | 'strict';

export type BillPaymentMode = 'online' | 'offline';

export type BillDisputeOutcome = 'rejected' | 'reissued' | 'waived';

export type PaymentAttemptStatus = 'created' | 'captured' | 'expired' | 'cancelled';

export type PaymentReconcileFlag = 'bill_not_payable' | 'duplicate_payment' | 'amount_mismatch';

export type BillingAuditAction =
  | 'payment_captured'
  | 'payment_refunded'
  | 'payment_flagged'
  | 'bill_cleared_offline'
  | 'bill_waived'
  | 'bill_reopened'
  | 'bill_voided'
  // Manual-UPI flow (031b)
  | 'bill_sent'
  | 'line_cancelled'
  | 'line_restored'
  | 'line_released_by_system'
  | 'review_requested'
  | 'review_answered'
  | 'bill_revised'
  | 'payment_submitted'
  | 'payment_accepted'
  | 'payment_rejected'
  | 'bill_closed_by_admin'
  | 'proof_viewed_by_admin'
  | 'proof_files_deleted'
  | 'payee_changed'
  | 'escalation_requested'
  | 'utr_setting_changed'
  | 'owner_nudged'
  | 'window_unlocked'
  | 'batch_opened'
  | 'batch_discarded'
  | 'account_deactivated';

/** Why a bill line is inactive: an owner category (a decision) or a system value (a release). */
export type BillLineOwnerCancelCategory =
  | 'paid_earlier'
  | 'negotiated'
  | 'no_show_waived'
  | 'show_not_held'
  | 'price_error'
  | 'other';

export type BillLineSystemReleaseCategory =
  | 'source_cancelled'
  | 'source_changed'
  | 'superseded'
  | 'batch_discarded';

export type BillLineRemovedCategory = BillLineOwnerCancelCategory | BillLineSystemReleaseCategory;

export type BillingBatchStatus = 'open' | 'sent' | 'discarded';

export type BillingCoverageKind = 'week' | 'all_unbilled' | 'range';

export type PaymentSubmissionStatus = 'pending' | 'accepted' | 'rejected';

export type PaymentFileDupFlag =
  | 'none'
  | 'same_bill_earlier'
  | 'same_venue_other_bill'
  | 'other_venue'
  | 'similar_image';

export type BillMessageKind = 'review_request' | 'owner_reply' | 'reject_reason' | 'revision_note';

export type BillMessageAuthorRole = 'comedian' | 'owner';

export type BillingActorRole = 'comedian' | 'owner' | 'admin' | 'system' | 'razorpay';

export type WebhookEventStatus = 'received' | 'processed' | 'failed' | 'ignored';

/** `billing_settings`: the single row of global defaults (admin only). */
export interface BillingSettings {
  billing_enabled: boolean;
  billing_start_date: string | null;
  dues_policy_default: DuesPolicy;
  due_days: number;
  commission_bps: number;
  fee_share_bps: number;
  auto_send_after_hours: number;
  max_spot_price_paise: number;
  auto_send_cap_paise: number;
  min_online_amount_paise: number;
  dispute_pause_days: number;
  reminder_max: number;
  webhook_payload_retention_days: number;
  notification_retention_days: number;
  /** null = never archive. */
  audit_archive_after_months: number | null;
  // Manual-UPI flow (031b)
  review_rounds_max: number;
  reject_max: number;
  escalate_after_days: number;
  owner_nudge_hours: number;
  proof_retention_days: number;
  max_files_per_submission: number;
  max_file_bytes: number;
  submissions_per_bill_per_day: number;
  max_bill_age_days: number;
  max_range_days: number;
  owner_nudge_days: number;
  unbilled_alert_days: number;
  revision_grace_days: number;
  max_revisions_per_bill: number;
  max_open_bills_per_comedian_venue: number;
  pair_reject_max: number;
  pair_reject_window_days: number;
  updated_by: string | null;
  updated_at: string;
}

/** `venue_billing_settings`: per-venue switches. A venue has no row until an admin creates one. */
export interface VenueBillingSettings {
  venue_id: string;
  enabled: boolean;
  /** Owner's choice ('strict' = switch on, 'lenient' = off); null = inherit the global default. */
  dues_policy: DuesPolicy | null;
  /** Set = locked; the owner sees it read-only. */
  dues_policy_admin_override: DuesPolicy | null;
  auto_send: boolean;
  due_days: number | null;
  commission_bps_override: number | null;
  /** Pay-button eligibility while Route is not used. */
  online_payments_enabled: boolean;
  // Manual-UPI flow (031b)
  payee_upi_id: string | null;
  payee_name: string | null;
  payee_confirmed_at: string | null;
  payee_changed_at: string | null;
  /** false = the UTR is optional (default); true = compulsory. Frozen on each bill at send. */
  utr_required: boolean;
  utr_setting_changed_at: string | null;
  updated_by: string | null;
  updated_at: string;
}

export interface Bill {
  id: string;
  /** Human reference like "B-000123"; not an invoice number. */
  bill_number: string;
  venue_id: string;
  venue_owner_id: string;
  comedian_id: string;
  venue_name: string;
  comedian_name: string;
  /** Old weekly design only (the Monday IST, YYYY-MM-DD); null on every bill made by the batch flow. */
  week_start: string | null;
  status: BillStatus;
  mode: BillingMode;
  amount_due_paise: number;
  /** Frozen when the bill is sent; zero while a draft. */
  commission_bps: number;
  fee_share_bps: number;
  commission_paise: number;
  fee_share_paise: number;
  venue_net_paise: number;
  payment_mode: BillPaymentMode | null;
  due_at: string | null;
  generated_at: string;
  auto_send_at: string | null;
  sent_at: string | null;
  /** null on a sent bill = sent by the system (auto-send). */
  sent_by: string | null;
  paid_at: string | null;
  cleared_at: string | null;
  cleared_by: string | null;
  clear_reason: string | null;
  clear_reference: string | null;
  voided_at: string | null;
  voided_by: string | null;
  void_reason: string | null;
  supersedes_bill_id: string | null;
  disputed_at: string | null;
  dispute_reason: string | null;
  dispute_resolved_at: string | null;
  dispute_outcome: BillDisputeOutcome | null;
  last_reminded_at: string | null;
  reminder_count: number;
  /** A line's request or show changed after the line was created. */
  needs_review: boolean;
  is_demo: boolean;
  updated_at: string;
  // Manual-UPI flow (031b)
  /** First bill of the revision chain (its own id for revision 1). */
  root_bill_id: string | null;
  revision: number;
  payee_upi_snapshot: string | null;
  payee_name_snapshot: string | null;
  review_rounds: number;
  reject_count: number;
  status_changed_at: string;
  escalation_requested_at: string | null;
  accepted_at: string | null;
  /** Only ever the bill's own venue owner. */
  accepted_by: string | null;
  closed_at: string | null;
  closed_by: string | null;
  close_reason: string | null;
  /** The venue's UTR rule frozen at send. */
  utr_required_snapshot: boolean;
  due_days_snapshot: number | null;
  batch_id: string | null;
  /** Earliest and latest show date of the active lines, frozen at send; descriptive only. */
  covers_from: string | null;
  covers_to: string | null;
}

export interface BillLine {
  id: string;
  bill_id: string;
  request_id: string;
  show_id: string;
  venue_name: string;
  show_date: string;
  start_time: string;
  end_time: string;
  spot_type: PoolType;
  label: string;
  /** 0 for a free spot. */
  amount_paise: number;
  active: boolean;
  removed_at: string | null;
  /** null on an inactive line = released by the system. */
  removed_by: string | null;
  removed_reason: string | null;
  source_changed_at: string | null;
  created_at: string;
  // Manual-UPI flow (031b)
  removed_category: BillLineRemovedCategory | null;
  /** True on a fee the owner added back through a revision (Y8). */
  reinstated: boolean;
}

/** `billing_payments`: one row per payment attempt (a Razorpay Payment Link). */
export interface BillingPayment {
  id: string;
  bill_id: string;
  comedian_id: string;
  mode: BillingMode;
  /** Sent to Razorpay as reference_id (at most 40 characters, unique). */
  reference_id: string;
  /** null until the link has been created at Razorpay. */
  razorpay_payment_link_id: string | null;
  short_url: string | null;
  expires_at: string;
  amount_paise: number;
  status: PaymentAttemptStatus;
  razorpay_payment_id: string | null;
  razorpay_order_id: string | null;
  method: string | null;
  /** What Razorpay actually captured (differs from amount_paise on amount_mismatch). */
  captured_amount_paise: number | null;
  fee_paise: number | null;
  tax_paise: number | null;
  captured_at: string | null;
  reconcile_flag: PaymentReconcileFlag | null;
  reconcile_resolved_at: string | null;
  reconcile_resolved_by: string | null;
  reconcile_note: string | null;
  refund_id: string | null;
  /** Free text until the refund test has shown Razorpay's real values. */
  refund_status: string | null;
  refunded_paise: number;
  created_at: string;
  updated_at: string;
}

/** `billing_events`: the append-only audit trail (fixed columns, no free-form metadata). */
export interface BillingAuditEvent {
  id: number;
  created_at: string;
  action: BillingAuditAction;
  bill_id: string | null;
  bill_number: string | null;
  from_status: string | null;
  to_status: string | null;
  amount_paise: number | null;
  week_start: string | null;
  comedian_id: string | null;
  comedian_name: string | null;
  venue_id: string | null;
  venue_name: string | null;
  venue_owner_id: string | null;
  actor_id: string | null;
  actor_role: BillingActorRole | null;
  actor_name: string | null;
  reason: string | null;
  reference: string | null;
  payment_id: string | null;
  razorpay_payment_id: string | null;
  method: string | null;
  mode: BillingMode | null;
  fee_paise: number | null;
  is_demo: boolean;
  // Manual-UPI flow (031b)
  utr: string | null;
  payee_upi: string | null;
  revision: number | null;
  file_sha256: string[] | null;
  batch_id: string | null;
  /** True when the owner typed the confirmation word (cancel, waive, received, close, deactivate). */
  confirmed_typed: boolean | null;
  line_id: string | null;
}

/** `billing_batches`: the owner's review session. One open batch per venue. */
export interface BillingBatch {
  id: string;
  venue_id: string;
  created_by: string;
  coverage_kind: BillingCoverageKind;
  covers_from: string | null;
  covers_to: string | null;
  /** The instant the batch was opened; a show that ended later belongs to the next batch. */
  covers_until: string;
  status: BillingBatchStatus;
  created_at: string;
  sent_at: string | null;
  discarded_at: string | null;
  is_demo: boolean;
}

/** `payment_submissions`: what the comedian says they paid. Clients read only the listed columns. */
export interface PaymentSubmission {
  id: string;
  bill_id: string;
  comedian_id: string;
  venue_id: string;
  venue_owner_id: string;
  revision: number;
  attempt_no: number;
  amount_paise: number;
  /** 12 digits, optional unless the bill's rule says required. */
  utr: string | null;
  /** The owner's own UTR from their statement, set at accept. */
  verified_utr: string | null;
  status: PaymentSubmissionStatus;
  submitted_at: string;
  decided_at: string | null;
  /** Only ever the bill's venue owner. */
  decided_by: string | null;
  decision_reason: string | null;
  amount_received_paise: number | null;
}

/** `submission_files`, as a client may read it (never the storage path or hashes). */
export interface SubmissionFile {
  id: string;
  submission_id: string;
  mime: string;
  byte_size: number;
  width: number | null;
  height: number | null;
  created_at: string;
  deleted_at: string | null;
}

/** `bill_messages`: immutable; the retention purge blanks the text and stamps `body_purged_at`. */
export interface BillMessage {
  id: string;
  bill_id: string;
  root_bill_id: string;
  revision: number;
  submission_id: string | null;
  author_id: string;
  author_role: BillMessageAuthorRole;
  kind: BillMessageKind;
  body: string;
  body_purged_at: string | null;
  created_at: string;
}

export interface BillingException {
  id: string;
  venue_id: string;
  comedian_id: string;
  reason: string;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

/** `notifications`: in-app notices for comedians and owners. */
export interface BillingNotification {
  id: string;
  user_id: string;
  kind: string;
  title: string;
  body: string | null;
  link: string | null;
  bill_id: string | null;
  dedupe_key: string | null;
  created_at: string;
  read_at: string | null;
}

// ---------------------------------------------------------------------------
// Owner billing API (Step 3). TYPES ONLY.
// ---------------------------------------------------------------------------

/** Why billing cannot be used right now (gate codes from the SQL functions). */
export type OwnerBillingInactiveReason = 'billing_off' | 'venue_not_active' | 'ambiguous_venue';

export interface OwnerBillingSettingsView {
  venue_id: string;
  venue_name: string;
  /** False while the global switch, the start date or the venue flag is off, or the venue is not live. */
  active: boolean;
  reason: OwnerBillingInactiveReason | null;
  payee_upi_id: string | null;
  payee_name: string | null;
  utr_required: boolean;
  due_days: number;
}

export interface OwnerHeldComedian {
  comedian_id: string;
  comedian_name: string;
  spots: number;
  reason: 'escalated' | 'too_many_open_bills';
}

export interface OwnerUnbilledSummary {
  enabled: boolean;
  reason?: OwnerBillingInactiveReason;
  spots?: number;
  comedians?: number;
  total_paise?: number;
  oldest_show_date?: string | null;
  days_waiting?: number | null;
  unpriced_spots?: number;
  open_batch?: { id: string; opened_at: string; hours_open: number } | null;
  held?: OwnerHeldComedian[];
}

/** What each coverage choice would bill, before anything is created. */
export interface OwnerCoveragePreview {
  kind: BillingCoverageKind;
  from: string | null;
  to: string | null;
  comedians: number;
  spots: number;
  total_paise: number;
  unpriced_spots: number;
}

export interface OwnerBillLineView {
  id: string;
  show_date: string;
  start_time: string;
  end_time: string;
  label: string;
  spot_type: string;
  amount_paise: number;
  active: boolean;
  removed_category: BillLineRemovedCategory | null;
  removed_reason: string | null;
  /** True when the show moved or changed after the line was made; the owner must acknowledge. */
  flagged: boolean;
}

export interface OwnerDraftBillView {
  id: string;
  comedian_id: string;
  comedian_name: string;
  needs_review: boolean;
  active_total_paise: number;
  covers_from: string | null;
  covers_to: string | null;
  /** Set when the comedian would be held at send (cap or escalation). */
  held_reason: OwnerHeldComedian['reason'] | null;
  lines: OwnerBillLineView[];
}

export interface OwnerBatchView {
  id: string;
  coverage_kind: BillingCoverageKind;
  covers_from: string | null;
  covers_to: string | null;
  created_at: string;
  fingerprint: string;
  flagged_bills: number;
  unpriced_spots: number;
  /** Spots that go back to the pool if the batch is discarded. */
  active_spots: number;
  total_paise: number;
  bills: OwnerDraftBillView[];
}

export interface OwnerBatchResponse {
  /** False when billing is not usable for this venue; `batch` is then null. */
  active: boolean;
  reason: OwnerBillingInactiveReason | null;
  batch: OwnerBatchView | null;
}

export interface OwnerSendBillsResult {
  batch_id: string;
  sent: number;
  voided: number;
  held: { bill_id: string; comedian_id: string; comedian_name: string; reason: string }[];
  total_paise: number;
  due_at: string;
}

// ---------------------------------------------------------------------------
// Comedian bills API (Step 4). TYPES ONLY.
// ---------------------------------------------------------------------------

export interface ComedianBillLineView {
  id: string;
  show_date: string;
  start_time: string;
  end_time: string;
  spot_type: string;
  label: string;
  amount_paise: number;
  /** Set on an unsettled bill when the spot or show behind the fee was cancelled or changed. */
  warning?: BillLineWarning;
}

export type BillLineWarning = 'cancelled' | 'changed';

/** What one revision of a bill removed or added back. */
export interface BillRevisionChange {
  revision: number;
  previous_amount_paise: number | null;
  amount_paise: number;
  removed: (ComedianBillLineView & {
    category: BillLineOwnerCancelCategory | 'source_cancelled';
    note: string | null;
  })[];
  added_back: ComedianBillLineView[];
}

/** One bill as the comedian sees it. Drafts, void and superseded bills are never sent. */
export interface ComedianBillView {
  id: string;
  bill_number: string;
  venue_name: string;
  status: BillStatus;
  amount_due_paise: number;
  due_at: string | null;
  sent_at: string | null;
  covers_from: string | null;
  covers_to: string | null;
  /** 1 for an original bill; higher for a revision. */
  revision: number;
  /** Number of the first bill of the chain; set on revisions only. */
  original_bill_number?: string;
  /** The owner's reason; set on waived and received-outside-the-app bills only. */
  clear_reason?: string;
  payee_upi_id: string | null;
  payee_name: string | null;
  utr_required: boolean;
  /** A QR can be shown for this bill (only while it can be paid). Fetch it from /api/me/bills/:id/qr. */
  has_qr?: boolean;
  lines: ComedianBillLineView[];
  /** Whole days until the due date (negative once overdue). Computed by the server. */
  days_left: number | null;
  overdue: boolean;
  due_soon: boolean;
  /** An admin is looking at this bill (escalated). */
  with_admin: boolean;
  /** Escalated under any of the four rules (asked, rejections, waiting, pair rejections). */
  escalated: boolean;
  /** Set on bills closed by an admin only. */
  close_reason?: string;
  /** `sent` or `rejected`: the comedian has something to do. */
  needs_action: boolean;
}

export interface ComedianBillMessageView {
  id: string;
  author_role: BillMessageAuthorRole;
  kind: BillMessageKind;
  /** Plain text only. Never rendered as markup. */
  body: string;
  revision: number;
  created_at: string;
}

export interface ComedianSubmissionView {
  id: string;
  attempt_no: number;
  status: 'pending' | 'accepted' | 'rejected';
  utr: string | null;
  submitted_at: string;
  decided_at: string | null;
  decision_reason: string | null;
  /** Which revision of the bill it paid. */
  revision: number;
  /** Ids for GET /api/billing/files/:fileId/url; files removed by retention are left out. */
  file_ids: string[];
}

export interface ComedianBillDetail {
  bill: ComedianBillView;
  thread: ComedianBillMessageView[];
  /** The comedian's own payment submissions for this bill and its earlier revisions, newest first. */
  submissions: ComedianSubmissionView[];
  /** Newest revision first; empty for a bill never revised. */
  changes: BillRevisionChange[];
  review: {
    rounds_used: number;
    rounds_max: number;
    can_request: boolean;
    can_ask_admin: boolean;
  };
}

export interface ComedianBillingStatus {
  /** Bills with status `sent` or `rejected`. */
  action_needed: number;
  overdue: number;
  unread_notices: number;
}

// ---- Owner verification (Step 6) -------------------------------------------------------------

/** One sent bill as its venue owner sees it. Drafts and replaced bills are never listed. */
export interface OwnerBillView {
  id: string;
  bill_number: string;
  venue_name: string;
  comedian_name: string;
  status: BillStatus;
  amount_due_paise: number;
  due_at: string | null;
  sent_at: string | null;
  covers_from: string | null;
  covers_to: string | null;
  revision: number;
  /** Number of the first bill of the chain; set on revisions only. */
  original_bill_number?: string;
  /** Set on waived and received-outside-the-app bills only. */
  clear_reason?: string;
  /** The rule the bill was sent under. */
  utr_required: boolean;
  /** Times a payment on this bill has been rejected. */
  reject_count: number;
  /** A show or request behind a fee changed after the bill was made. */
  needs_review: boolean;
  /** An admin has been asked to look at this bill. */
  with_admin: boolean;
  /** Escalated under any of the four rules (asked, rejections, waiting, pair rejections). */
  escalated: boolean;
  /** Set on bills closed by an admin only. */
  close_reason?: string;
  overdue: boolean;
  /** When the payment now waiting for a decision was submitted; null if none is waiting. */
  waiting_since: string | null;
  lines: ComedianBillLineView[];
}

export interface OwnerSubmissionView {
  id: string;
  attempt_no: number;
  revision: number;
  status: PaymentSubmissionStatus;
  amount_paise: number;
  /** As typed by the comedian; not proof of anything. */
  utr: string | null;
  /** The owner's own UTR, recorded at accept. */
  verified_utr: string | null;
  amount_received_paise: number | null;
  /** A warning only. It never says which bill, venue or person matched. */
  duplicate_flag: PaymentFileDupFlag;
  submitted_at: string;
  decided_at: string | null;
  decision_reason: string | null;
  file_ids: string[];
}

export interface OwnerBillDetail {
  bill: OwnerBillView;
  thread: ComedianBillMessageView[];
  /** This bill and its earlier revisions, newest first. */
  submissions: OwnerSubmissionView[];
  /** Newest revision first; empty for a bill never revised. */
  changes: BillRevisionChange[];
  /** Fees the owner cancelled on this chain and has not added back. */
  removed_fees: OwnerRemovedFee[];
  /** Revisions still allowed. Removing only cancelled-show fees is allowed even at 0. */
  revisions_left: number;
}

export interface OwnerRemovedFee extends ComedianBillLineView {
  category: BillLineOwnerCancelCategory;
  note: string | null;
  can_add_back: boolean;
}

export interface OwnerBillingStatus {
  /** Bills with a payment waiting for the owner's decision. */
  waiting: number;
  /** Bills where the comedian asked for a review and has no reply yet. */
  reviews: number;
  unread_notices: number;
}

export interface OwnerDecisionResponse {
  status: BillStatus;
  /** The decision had already been made; nothing changed this time. */
  replayed: boolean;
}

// ---- admin payments (Step 8) -------------------------------------------------------------------

export type AdminEscalationReason = "asked" | "rejections" | "waiting" | "pair_rejections";

/** One bill in the admin's escalated or cleared list. */
export interface AdminBillRow {
  id: string;
  bill_number: string;
  original_bill_number?: string;
  revision: number;
  venue_name: string;
  comedian_name: string;
  status: BillStatus;
  amount_due_paise: number;
  due_at: string | null;
  sent_at: string | null;
  status_changed_at: string;
  reject_count: number;
  review_rounds: number;
  /** Empty unless the bill is open and escalated. */
  reasons: AdminEscalationReason[];
  clear_reason?: string;
  close_reason?: string;
}

export interface AdminBillDetail {
  bill: AdminBillRow;
  owner_name: string | null;
  payee_upi_id: string | null;
  lines: ComedianBillLineView[];
  thread: ComedianBillMessageView[];
  changes: BillRevisionChange[];
  submissions: OwnerSubmissionView[];
  /** The audit trail of this bill and its earlier revisions, oldest first. */
  history: {
    id: number;
    created_at: string;
    action: string;
    actor_role: string | null;
    actor_name: string | null;
    reason: string | null;
    revision: number | null;
  }[];
  can_close: boolean;
  can_reopen: boolean;
}

/** One approved venue on the admin payments page. */
export interface AdminBillingVenue {
  venue_id: string;
  name: string;
  city: string | null;
  owner_name: string | null;
  suspended: boolean;
  enabled: boolean;
  payee_set: boolean;
  /** The venue has a payment QR an admin can look at or remove. */
  has_qr: boolean;
  /** Why nothing can be billed although the venue is switched on. */
  blocked_reason: string | null;
  spots: number;
  comedians: number;
  total_paise: number;
  oldest_show_date: string | null;
  days_waiting: number | null;
  sitting: boolean;
  unpriced_spots: number;
  open_batch_hours: number | null;
  unlocked_from: string | null;
  last_reminded_at: string | null;
}

export interface AdminBillingVenues {
  billing_enabled: boolean;
  billing_start_date: string | null;
  venues: AdminBillingVenue[];
}

// Dues block (Step 9).
export interface DuesPerson {
  comedian_id: string;
  comedian_name: string;
  /** Their own overdue bills at this venue (0 for a person listed only for an exception). */
  bills: number;
  amount_due_paise: number;
  exception: { reason: string; expires_at: string | null; by_admin: boolean } | null;
}

export interface DuesOverview {
  /** Billing is on globally and for the venue; the block does nothing otherwise. */
  billing_on: boolean;
  owner_choice: DuesPolicy | null;
  /** Set = the admin has fixed the switch and the owner cannot change it. */
  admin_override: DuesPolicy | null;
  block_on: boolean;
  /** People with overdue bills and no exception. */
  would_block: number;
  people: DuesPerson[];
}

export type ComedianDuesStatus =
  | { blocked: false }
  | {
      blocked: true;
      /** The overdue bills belong to another account with the same email; none are described. */
      linked_only: boolean;
      amount_due_paise: number;
      bills: { bill_id: string; bill_number: string; amount_paise: number; due_at: string }[];
    };

// ---- Account protection (Step 10) -------------------------------------------------------------

export interface AccountBlockers {
  open_bills: number;
  upcoming_spots: number;
  recent_spots: number;
  /** When the last recently performed spot stops blocking; null when there is none. */
  recent_clear_at: string | null;
  /** Names of this owner's venues that are live (approved and not suspended). */
  live_venues: string[];
  is_admin: boolean;
  blocked: boolean;
}

export interface AdminAccount {
  id: string;
  name: string;
  email: string;
  role: "comedian" | "venue_producer" | "admin";
  is_active: boolean;
  /** Whether sign-in is banned; null when it could not be checked. */
  sign_in_banned: boolean | null;
  /** Other accounts whose email counts as the same address for the dues block. */
  matching_accounts: number;
  /** True when an admin has unlinked this account from that matching. */
  email_unlinked: boolean;
  blockers: AccountBlockers;
}

export interface AdminAccountMatch {
  id: string;
  name: string;
  email: string;
  role: AdminAccount["role"];
  is_active: boolean;
  /** Venues this account owns. */
  venue_names: string[];
}

export interface AdminAccountSearch {
  results: AdminAccountMatch[];
  /** True when there are more matches than were returned. */
  more: boolean;
}

/** A comedian on a reserved list, as the venue owner sees them. */
export interface ReservedComedian {
  comedian_id: string;
  name: string;
  email: string;
  instagram_url: string | null;
  x_url: string | null;
  youtube_url: string | null;
  contact_email: string | null;
}

/** GET /api/owner/reserved (the venue) and /api/owner/reserved/shows/:id (one show). */
export interface ReservedList {
  allow_all: boolean;
  people: ReservedComedian[];
}

/** PUT body for a list, and `reserved` on POST /api/venue-shows. keep and add go together. */
export interface ReservedListChange {
  allow_all?: boolean;
  /** Ids of comedians already on a list who stay on it. */
  keep?: string[];
  /** Email addresses to add, exactly as typed. */
  add?: string[];
}

/** POST /api/owner/reserved/search */
export interface ReservedSearchResult {
  match: ReservedComedian | null;
}

/** GET /api/me/reserved/venues/:id */
export interface ReservedBlockedSpots {
  blocked_spot_ids: string[];
}

// ---- the venue's payment QR (migration 040) --------------------------------

export interface OwnerPaymentQr {
  /** False when the server has no bucket set up. */
  configured: boolean;
  qr: { url: string | null; uploaded_at: string } | null;
}

export interface AdminPaymentQr {
  qr: { url: string | null; upi_id: string; uploaded_at: string; current: boolean } | null;
}

/** The owner's venue photos: the display order, the first is the cover. */
export interface OwnerVenuePhotos {
  configured: boolean;
  suspended: boolean;
  max: number;
  photos: string[];
}
