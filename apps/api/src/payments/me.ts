import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';
import type {
  BillMessageAuthorRole,
  BillMessageKind,
  BillStatus,
  BillingNotification,
  ComedianBillDetail,
  ComedianBillMessageView,
  ComedianBillView,
  ComedianBillingStatus,
  ComedianSubmissionView,
} from '@repo/types';

// Comedian billing routes (Step 4): what I owe, why, and my notices (the notice routes also serve
// venue owners). Every query filters by the
// caller's own id and answers 404 for anything that is not theirs. Drafts, void and superseded
// bills are never returned. Cancelled fees are never shown to the comedian (only active lines).
// Read-only except "mark notices read" (payments are submitted in upload.ts). No amounts are accepted
// from the client. The duplicate flag, idempotency keys, storage paths and hashes are never returned.

interface MeDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'comedian') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The statuses a comedian can see. */
const VISIBLE: BillStatus[] = [
  'sent',
  'review_requested',
  'submitted',
  'rejected',
  'accepted',
  'paid_offline',
  'waived',
  'closed_by_admin',
];
const NEEDS_ACTION: BillStatus[] = ['sent', 'rejected'];
const DUE_SOON_DAYS = 2;
const MAX_BILLS = 100;
const MAX_NOTICES = 30;
const MAX_READ_IDS = 100;

const BILL_COLUMNS =
  'id, bill_number, venue_name, status, amount_due_paise, due_at, sent_at, covers_from, covers_to, revision, root_bill_id, ' +
  'payee_upi_snapshot, payee_name_snapshot, utr_required_snapshot, escalation_requested_at';

type BillRow = {
  id: string;
  bill_number: string;
  venue_name: string;
  status: BillStatus;
  amount_due_paise: number;
  due_at: string | null;
  sent_at: string | null;
  covers_from: string | null;
  covers_to: string | null;
  revision: number;
  root_bill_id: string | null;
  payee_upi_snapshot: string | null;
  payee_name_snapshot: string | null;
  utr_required_snapshot: boolean;
  escalation_requested_at: string | null;
};

type LineRow = {
  id: string;
  bill_id: string;
  show_date: string;
  start_time: string;
  end_time: string;
  spot_type: string;
  label: string;
  amount_paise: number;
};

type SubmissionRow = Omit<ComedianSubmissionView, 'file_ids'> & {
  submission_files: { id: string; deleted_at: string | null }[];
};

function istDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
}

/** Whole India-time calendar days from today to the due day. Negative once the due day has passed. */
export function istDaysLeft(dueAt: string | null, now: Date): number | null {
  if (!dueAt) return null;
  const due = new Date(`${istDay(new Date(dueAt))}T00:00:00Z`).getTime();
  const today = new Date(`${istDay(now)}T00:00:00Z`).getTime();
  return Math.round((due - today) / 86_400_000);
}

function toView(b: BillRow, lines: LineRow[], now: Date): ComedianBillView {
  const needsAction = NEEDS_ACTION.includes(b.status);
  const overdue = needsAction && b.due_at !== null && new Date(b.due_at).getTime() < now.getTime();
  const left = istDaysLeft(b.due_at, now);
  const settled = ['accepted', 'paid_offline', 'waived', 'closed_by_admin'].includes(b.status);
  return {
    id: b.id,
    bill_number: b.bill_number,
    venue_name: b.venue_name,
    status: b.status,
    amount_due_paise: b.amount_due_paise,
    due_at: b.due_at,
    sent_at: b.sent_at,
    covers_from: b.covers_from,
    covers_to: b.covers_to,
    revision: b.revision,
    payee_upi_id: b.payee_upi_snapshot,
    payee_name: b.payee_name_snapshot,
    utr_required: b.utr_required_snapshot,
    lines: lines.map((l) => ({
      id: l.id,
      show_date: l.show_date,
      start_time: l.start_time,
      end_time: l.end_time,
      spot_type: l.spot_type,
      label: l.label,
      amount_paise: l.amount_paise,
    })),
    days_left: settled ? null : left,
    overdue,
    due_soon: needsAction && !overdue && left !== null && left <= DUE_SOON_DAYS,
    with_admin: !settled && b.escalation_requested_at !== null,
    needs_action: needsAction,
  };
}

export function registerComedianBillingRoutes(app: Express, deps: MeDeps): void {
  const { requireUser, requireRole, supabaseAdmin } = deps;
  const guard: RequestHandler[] = [requireUser, requireRole('comedian'), deps.limits.byMethod];
  // Notices belong to whoever they were written for (comedians and venue owners): any signed-in
  // user, and always filtered to their own rows.
  const ownNotices: RequestHandler[] = [requireUser, deps.limits.byMethod];

  function fail500(res: Response, where: string, error: { message?: string } | null) {
    console.error(`[me-billing] ${where}:`, error?.message);
    res.status(500).json({ error: 'billing_request_failed' });
  }

  async function activeLines(billIds: string[]): Promise<Map<string, LineRow[]> | null> {
    const map = new Map<string, LineRow[]>();
    if (billIds.length === 0) return map;
    const { data, error } = await supabaseAdmin
      .from('bill_lines')
      .select('id, bill_id, show_date, start_time, end_time, spot_type, label, amount_paise')
      .in('bill_id', billIds)
      .eq('active', true)
      .order('show_date', { ascending: true })
      .order('start_time', { ascending: true });
    if (error) {
      console.error('[me-billing] lines:', error.message);
      return null;
    }
    for (const l of (data ?? []) as LineRow[]) {
      const arr = map.get(l.bill_id) ?? [];
      arr.push(l);
      map.set(l.bill_id, arr);
    }
    return map;
  }

  // ---- bills --------------------------------------------------------------------------------

  app.get('/api/me/bills', ...guard, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const { data, error } = await supabaseAdmin
      .from('bills')
      .select(BILL_COLUMNS)
      .eq('comedian_id', req.userId as string)
      .in('status', VISIBLE)
      .order('sent_at', { ascending: false })
      .limit(MAX_BILLS);
    if (error) return fail500(res, 'bills', error);
    const rows = (data ?? []) as unknown as BillRow[];
    const lines = await activeLines(rows.map((b) => b.id));
    if (!lines) return fail500(res, 'bills lines', null);
    const now = new Date();
    const out: ComedianBillView[] = rows.map((b) => toView(b, lines.get(b.id) ?? [], now));
    res.status(200).json(out);
  });

  app.get('/api/me/bills/:id', ...guard, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const { data, error } = await supabaseAdmin
      .from('bills')
      .select(BILL_COLUMNS)
      .eq('id', id)
      .eq('comedian_id', req.userId as string)
      .in('status', VISIBLE)
      .maybeSingle();
    if (error) return fail500(res, 'bill', error);
    if (!data) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const bill = data as unknown as BillRow;
    const lines = await activeLines([bill.id]);
    if (!lines) return fail500(res, 'bill lines', null);

    // The thread belongs to the whole revision chain (messages carry the root bill id).
    const root = bill.root_bill_id ?? bill.id;
    const { data: msgs, error: eM } = await supabaseAdmin
      .from('bill_messages')
      .select('id, author_role, kind, body, body_purged_at, revision, created_at')
      .eq('root_bill_id', root)
      .order('created_at', { ascending: true });
    if (eM) return fail500(res, 'messages', eM);

    const thread: ComedianBillMessageView[] = (msgs ?? []).map((m) => ({
      id: m.id as string,
      author_role: m.author_role as BillMessageAuthorRole,
      kind: m.kind as BillMessageKind,
      body: m.body_purged_at ? 'This message was removed after the retention period.' : (m.body as string),
      revision: m.revision as number,
      created_at: m.created_at as string,
    }));
    const { data: subs, error: eS } = await supabaseAdmin
      .from('payment_submissions')
      .select('id, attempt_no, status, utr, submitted_at, decided_at, decision_reason, submission_files(id, deleted_at, created_at)')
      .eq('bill_id', bill.id)
      .eq('comedian_id', req.userId as string)
      .order('attempt_no', { ascending: false });
    if (eS) return fail500(res, 'submissions', eS);
    const submissions: ComedianSubmissionView[] = ((subs ?? []) as unknown as SubmissionRow[]).map((s) => ({
      id: s.id,
      attempt_no: s.attempt_no,
      status: s.status,
      utr: s.utr,
      submitted_at: s.submitted_at,
      decided_at: s.decided_at,
      decision_reason: s.decision_reason,
      file_ids: s.submission_files.filter((f) => !f.deleted_at).map((f) => f.id),
    }));
    const body: ComedianBillDetail = { bill: toView(bill, lines.get(bill.id) ?? [], new Date()), thread, submissions };
    res.status(200).json(body);
  });

  // ---- counts for the Navbar dot -------------------------------------------------------------

  app.get('/api/me/billing-status', ...guard, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const userId = req.userId as string;
    const [bills, unread] = await Promise.all([
      supabaseAdmin.from('bills').select('status, due_at').eq('comedian_id', userId).in('status', NEEDS_ACTION),
      supabaseAdmin.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', userId).is('read_at', null),
    ]);
    if (bills.error) return fail500(res, 'status bills', bills.error);
    if (unread.error) return fail500(res, 'status notices', unread.error);
    const now = Date.now();
    const rows = (bills.data ?? []) as { status: BillStatus; due_at: string | null }[];
    const body: ComedianBillingStatus = {
      action_needed: rows.length,
      overdue: rows.filter((r) => r.due_at !== null && new Date(r.due_at).getTime() < now).length,
      unread_notices: unread.count ?? 0,
    };
    res.status(200).json(body);
  });

  // ---- notices -------------------------------------------------------------------------------

  app.get('/api/me/notifications', ...ownNotices, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const { data, error } = await supabaseAdmin
      .from('notifications')
      .select('id, user_id, kind, title, body, link, bill_id, dedupe_key, created_at, read_at')
      .eq('user_id', req.userId as string)
      .order('created_at', { ascending: false })
      .limit(MAX_NOTICES);
    if (error) return fail500(res, 'notices', error);
    res.status(200).json((data ?? []) as BillingNotification[]);
  });

  // "Mark as read" is only ever pressed by the user: nothing marks a notice read by itself.
  // No body = every unread notice of the caller; `ids` = just those (and still only the caller's).
  app.post('/api/me/notifications/read', ...ownNotices, async (req: AuthedRequest, res: Response) => {
    const { ids } = (req.body ?? {}) as { ids?: unknown };
    let query = supabaseAdmin
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', req.userId as string)
      .is('read_at', null);
    if (ids !== undefined) {
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_READ_IDS || !ids.every((i) => typeof i === 'string' && UUID_RE.test(i))) {
        res.status(400).json({ error: 'bad_ids' });
        return;
      }
      query = query.in('id', ids as string[]);
    }
    const { data, error } = await query.select('id');
    if (error) return fail500(res, 'mark read', error);
    res.status(200).json({ updated: data?.length ?? 0 });
  });
}
