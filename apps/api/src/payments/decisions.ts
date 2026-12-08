import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';
import { istDaysLeft } from './me.js';
import {
  OWNER_CANCEL_CATEGORIES,
  UNSETTLED,
  billingCaps,
  chainBills,
  chainThread,
  escalatedAmong,
  findPartyBill,
  lineWarnings,
  originalNumbers,
  revisionChanges,
  unbillableRequests,
} from './billReads.js';
import type {
  BillLineOwnerCancelCategory,
  BillLineWarning,
  BillStatus,
  ComedianBillLineView,
  OwnerBillDetail,
  OwnerBillView,
  OwnerBillingStatus,
  OwnerDecisionResponse,
  OwnerSubmissionView,
} from '@repo/types';

// The venue owner's sent bills and their decision on a submitted payment (Step 6). Every query
// filters by the caller's own id and answers 404 for anything that is not theirs. The SQL functions
// in migration 034 are the authority on who may decide; there is no admin or system route that can
// accept. Storage paths, file hashes, idempotency keys and anyone's contact details are never
// returned.

interface DecisionDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'venue_producer') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN: BillStatus[] = ['submitted', 'sent', 'rejected', 'review_requested'];
const SETTLED: BillStatus[] = ['accepted', 'paid_offline', 'waived', 'closed_by_admin'];
const MAX_OPEN = 500;
const MAX_SETTLED = 100;
const MAX_INT = 2_147_483_647;
// Generous outer bounds; the SQL function applies the real rules.
const MAX_REASON_BODY = 2000;
const MAX_UTR_BODY = 40;

const BILL_COLUMNS =
  'id, bill_number, venue_name, comedian_name, status, amount_due_paise, due_at, sent_at, covers_from, covers_to, ' +
  'revision, root_bill_id, utr_required_snapshot, reject_count, needs_review, escalation_requested_at, clear_reason, close_reason';

type BillRow = Omit<
  OwnerBillView,
  'utr_required' | 'with_admin' | 'escalated' | 'overdue' | 'waiting_since' | 'lines' | 'clear_reason' | 'close_reason' | 'original_bill_number'
> & {
  clear_reason: string | null;
  close_reason: string | null;
  root_bill_id: string | null;
  utr_required_snapshot: boolean;
  escalation_requested_at: string | null;
};

type LineRow = ComedianBillLineView & { bill_id: string; request_id: string; source_changed_at: string | null };

type SubmissionRow = Omit<OwnerSubmissionView, 'duplicate_flag' | 'file_ids'> & {
  file_dup_flag: OwnerSubmissionView['duplicate_flag'];
  submission_files: { id: string; deleted_at: string | null; created_at: string }[];
};

function statusForCode(code: string): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'state_changed':
    case 'amount_mismatch':
    case 'utr_in_use':
      return 409;
    default:
      return 400; // confirmation_required, invalid_utr, invalid_reason, bad_request
  }
}

function refuse(res: Response, status: number, code: string, extra: Record<string, unknown> = {}) {
  res.status(status).json({ error: code, code, ...extra });
}

function fail500(res: Response, where: string, error: { message?: string } | null) {
  console.error(`[owner-decisions] ${where}:`, error?.message);
  refuse(res, 500, 'billing_request_failed');
}

function toView(
  b: BillRow,
  lines: LineRow[],
  warnings: Map<string, BillLineWarning>,
  roots: Map<string, string>,
  waitingSince: string | null,
  escalated: Set<string>,
  now: Date,
): OwnerBillView {
  const unpaid = b.status === 'sent' || b.status === 'rejected';
  const left = istDaysLeft(b.due_at, now);
  return {
    id: b.id,
    bill_number: b.bill_number,
    venue_name: b.venue_name,
    comedian_name: b.comedian_name,
    status: b.status,
    amount_due_paise: b.amount_due_paise,
    due_at: b.due_at,
    sent_at: b.sent_at,
    covers_from: b.covers_from,
    covers_to: b.covers_to,
    revision: b.revision,
    original_bill_number: b.revision > 1 ? roots.get(b.root_bill_id ?? '') : undefined,
    clear_reason: b.status === 'waived' || b.status === 'paid_offline' ? (b.clear_reason ?? undefined) : undefined,
    close_reason: b.status === 'closed_by_admin' ? (b.close_reason ?? undefined) : undefined,
    utr_required: b.utr_required_snapshot,
    reject_count: b.reject_count,
    needs_review: b.needs_review,
    with_admin: !SETTLED.includes(b.status) && b.escalation_requested_at !== null,
    escalated: escalated.has(b.id),
    overdue: unpaid && left !== null && b.due_at !== null && new Date(b.due_at).getTime() < now.getTime(),
    waiting_since: waitingSince,
    lines: lines.map((l) => ({
      id: l.id,
      show_date: l.show_date,
      start_time: l.start_time,
      end_time: l.end_time,
      spot_type: l.spot_type,
      label: l.label,
      amount_paise: l.amount_paise,
      warning: warnings.get(l.id),
    })),
  };
}

export function registerOwnerDecisionRoutes(app: Express, deps: DecisionDeps): void {
  const { requireUser, requireRole, supabaseAdmin } = deps;
  const guard: RequestHandler[] = [requireUser, requireRole('venue_producer'), deps.limits.byMethod];
  const base = '/api/owner/billing';

  /** Active lines and the time of the waiting submission, for bills already known to be the caller's. */
  async function extras(billIds: string[]) {
    const lines = new Map<string, LineRow[]>();
    const waiting = new Map<string, string>();
    if (billIds.length === 0) return { lines, waiting };
    const [l, w] = await Promise.all([
      supabaseAdmin
        .from('bill_lines')
        .select('id, bill_id, show_date, start_time, end_time, spot_type, label, amount_paise, request_id, source_changed_at')
        .in('bill_id', billIds)
        .eq('active', true)
        .order('show_date', { ascending: true })
        .order('start_time', { ascending: true }),
      supabaseAdmin.from('payment_submissions').select('bill_id, submitted_at').in('bill_id', billIds).eq('status', 'pending'),
    ]);
    if (l.error || w.error) {
      console.error('[owner-decisions] extras:', (l.error ?? w.error)?.message);
      return null;
    }
    for (const row of (l.data ?? []) as LineRow[]) lines.set(row.bill_id, [...(lines.get(row.bill_id) ?? []), row]);
    for (const row of w.data ?? []) waiting.set(row.bill_id as string, row.submitted_at as string);
    return { lines, waiting };
  }

  /** The views of bills already known to be the caller's. Null if any read failed. */
  async function views(rows: BillRow[]): Promise<OwnerBillView[] | null> {
    const more = await extras(rows.map((b) => b.id));
    if (!more) return null;
    const unsettled = new Set(rows.filter((b) => UNSETTLED.includes(b.status)).map((b) => b.id));
    const [warnings, roots, escalated] = await Promise.all([
      lineWarnings(supabaseAdmin, [...more.lines.values()].flat(), unsettled),
      originalNumbers(supabaseAdmin, rows),
      escalatedAmong(supabaseAdmin, [...unsettled]),
    ]);
    if (!warnings || !roots || !escalated) return null;
    const now = new Date();
    return rows.map((b) => toView(b, more.lines.get(b.id) ?? [], warnings, roots, more.waiting.get(b.id) ?? null, escalated, now));
  }

  /** Fees the owner cancelled on this chain: each revision carries them onto the live bill. */
  async function removedFees(bill: BillRow): Promise<OwnerBillDetail['removed_fees'] | null> {
    const { data, error } = await supabaseAdmin
      .from('bill_lines')
      .select('id, show_date, start_time, end_time, spot_type, label, amount_paise, request_id, removed_category, removed_reason, reinstated')
      .eq('bill_id', bill.id)
      .eq('active', false)
      .in('removed_category', OWNER_CANCEL_CATEGORIES)
      .order('show_date', { ascending: true })
      .order('start_time', { ascending: true });
    if (error) {
      console.error('[owner-decisions] removed fees:', error.message);
      return null;
    }
    const gone = await unbillableRequests(supabaseAdmin, (data ?? []).map((l) => l.request_id as string));
    if (!gone) return null;
    const open = UNSETTLED.includes(bill.status) && bill.status !== 'submitted';
    return (data ?? []).map(({ request_id, removed_category, removed_reason, reinstated, ...line }) => ({
      ...(line as ComedianBillLineView),
      category: removed_category as BillLineOwnerCancelCategory,
      note: removed_reason as string | null,
      can_add_back: open && !reinstated && !gone.has(request_id as string),
    }));
  }

  app.get(`${base}/bills`, ...guard, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const mine = (statuses: BillStatus[], limit: number) =>
      supabaseAdmin
        .from('bills')
        .select(BILL_COLUMNS)
        .eq('venue_owner_id', req.userId as string)
        .in('status', statuses)
        .order('sent_at', { ascending: false })
        .limit(limit);
    // Two reads, so a long history can never push an open bill off the list.
    const [open, settled] = await Promise.all([mine(OPEN, MAX_OPEN), mine(SETTLED, MAX_SETTLED)]);
    if (open.error || settled.error) return fail500(res, 'bills', open.error ?? settled.error);
    const rows = [...(open.data ?? []), ...(settled.data ?? [])] as unknown as BillRow[];
    const out = await views(rows);
    if (!out) return fail500(res, 'bills detail', null);
    res.status(200).json(out);
  });

  app.get(`${base}/bills/:id`, ...guard, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) return refuse(res, 404, 'not_found');
    const userId = req.userId as string;
    const found = await findPartyBill<BillRow>(supabaseAdmin, BILL_COLUMNS, 'venue_owner_id', userId, id, [...OPEN, ...SETTLED]);
    if (!found) return fail500(res, 'bill', null);
    if (!found.bill) return refuse(res, 404, 'not_found');
    const bill = found.bill;
    const root = bill.root_bill_id ?? bill.id;

    const [view, thread, chain, caps, removed] = await Promise.all([
      views([bill]),
      chainThread(supabaseAdmin, root),
      chainBills(supabaseAdmin, root, bill.revision),
      billingCaps(supabaseAdmin),
      removedFees(bill),
    ]);
    if (!view || !thread || !chain || !caps || !removed) return fail500(res, 'bill detail', null);
    const changes = await revisionChanges(supabaseAdmin, chain);
    if (!changes) return fail500(res, 'bill changes', null);

    const subs = await supabaseAdmin
      .from('payment_submissions')
      .select(
        'id, attempt_no, revision, status, amount_paise, utr, verified_utr, amount_received_paise, file_dup_flag, ' +
          'submitted_at, decided_at, decision_reason, submission_files(id, deleted_at, created_at)',
      )
      .in('bill_id', chain.map((c) => c.id))
      .eq('venue_owner_id', userId)
      .order('submitted_at', { ascending: false });
    if (subs.error) return fail500(res, 'submissions', subs.error);
    const submissions: OwnerSubmissionView[] = ((subs.data ?? []) as unknown as SubmissionRow[]).map(
      ({ file_dup_flag, submission_files, ...s }) => ({
        ...s,
        duplicate_flag: file_dup_flag,
        file_ids: submission_files
          .filter((f) => !f.deleted_at)
          .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
          .map((f) => f.id),
      }),
    );
    const body: OwnerBillDetail = {
      bill: view[0],
      thread,
      submissions,
      changes,
      removed_fees: removed,
      revisions_left: Math.max(0, caps.max_revisions_per_bill - bill.revision + 1),
    };
    res.status(200).json(body);
  });

  /** The fields both decisions need. Answers 404 or 400 itself and returns null when unusable. */
  function decisionInput(req: Request, res: Response) {
    const billId = String(req.params.id ?? '');
    if (!UUID_RE.test(billId)) {
      refuse(res, 404, 'not_found');
      return null;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { submission_id, expected_status, expected_revision } = body;
    if (
      typeof submission_id !== 'string' ||
      !UUID_RE.test(submission_id) ||
      expected_status !== 'submitted' ||
      !Number.isInteger(expected_revision) ||
      (expected_revision as number) < 1 ||
      (expected_revision as number) > 9999
    ) {
      refuse(res, 400, 'bad_request');
      return null;
    }
    return { billId, submissionId: submission_id, expectedStatus: expected_status, expectedRevision: expected_revision as number, body };
  }

  function answer(res: Response, result: { data: unknown; error: { message?: string } | null }, where: string) {
    if (result.error) return fail500(res, where, result.error);
    const r = result.data as { success?: boolean; code?: string; status?: string; revision?: number; replayed?: boolean } | null;
    if (r?.success !== true) {
      const code = r?.code ?? 'billing_failed';
      return refuse(res, statusForCode(code), code, r?.status ? { status: r.status, revision: r.revision } : {});
    }
    const out: OwnerDecisionResponse = { status: r.status as BillStatus, replayed: r.replayed === true };
    res.status(200).json(out);
  }

  app.post(`${base}/bills/:id/accept`, ...guard, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const input = decisionInput(req, res);
    if (!input) return;
    const { amount_received_paise: amount, verified_utr: utr, confirmed } = input.body;
    if (confirmed !== true) return refuse(res, 400, 'confirmation_required');
    // The only amount a client ever sends: it is compared with the bill, never stored as the bill's.
    if (!Number.isInteger(amount) || (amount as number) < 1 || (amount as number) > MAX_INT) return refuse(res, 400, 'bad_request');
    if (utr !== undefined && utr !== null && (typeof utr !== 'string' || utr.length > MAX_UTR_BODY)) {
      return refuse(res, 400, 'invalid_utr');
    }
    const result = await supabaseAdmin.rpc('billing_accept_payment', {
      p_bill_id: input.billId,
      p_submission_id: input.submissionId,
      p_actor_id: req.userId,
      p_amount_received_paise: amount,
      p_verified_utr: utr ?? null,
      p_confirmed: true,
      p_expected_status: input.expectedStatus,
      p_expected_revision: input.expectedRevision,
    });
    answer(res, result, 'accept');
  });

  app.post(`${base}/bills/:id/reject`, ...guard, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const input = decisionInput(req, res);
    if (!input) return;
    const { reason } = input.body;
    if (typeof reason !== 'string' || reason.length > MAX_REASON_BODY) return refuse(res, 400, 'invalid_reason');
    const result = await supabaseAdmin.rpc('billing_reject_payment', {
      p_bill_id: input.billId,
      p_submission_id: input.submissionId,
      p_actor_id: req.userId,
      p_reason: reason,
      p_expected_status: input.expectedStatus,
      p_expected_revision: input.expectedRevision,
    });
    answer(res, result, 'reject');
  });

  // Counts for the owner's Navbar dot.
  app.get(`${base}/status`, ...guard, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const userId = req.userId as string;
    const count = (status: BillStatus) =>
      supabaseAdmin.from('bills').select('id', { count: 'exact', head: true }).eq('venue_owner_id', userId).eq('status', status);
    const [waiting, reviews, unread] = await Promise.all([
      count('submitted'),
      count('review_requested'),
      supabaseAdmin.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', userId).is('read_at', null),
    ]);
    if (waiting.error || reviews.error || unread.error) return fail500(res, 'status', waiting.error ?? reviews.error ?? unread.error);
    const body: OwnerBillingStatus = { waiting: waiting.count ?? 0, reviews: reviews.count ?? 0, unread_notices: unread.count ?? 0 };
    res.status(200).json(body);
  });
}
