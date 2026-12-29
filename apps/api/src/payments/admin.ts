import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';
import { SIGNED_URL_SECONDS, type ProofStorage } from './proofStorage.js';
import { confirmedSwitchOn, duesOverview, grantException, revokeException } from './dues.js';
import { chainBills, chainThread, originalNumbers, revisionChanges } from './billReads.js';
import type {
  AdminBillDetail,
  AdminBillingVenue,
  AdminBillRow,
  AdminEscalationReason,
  BillStatus,
  OwnerSubmissionView,
} from '@repo/types';

// Admin payment routes (Step 8). Authorisation is the `/api/admin` default-deny guard in index.ts,
// so these MUST be registered after it; the SQL functions in migration 035 check the admin role
// again. There is no route that accepts or rejects a payment, or that creates, sends or edits a
// bill or batch. Storage paths, file hashes and contact details are never returned, and a venue's
// address is never selected.

interface AdminDeps {
  supabaseAdmin: SupabaseClient;
  storage: ProofStorage;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN: BillStatus[] = ['sent', 'review_requested', 'submitted', 'rejected'];
const CLEARED: BillStatus[] = ['waived', 'paid_offline', 'closed_by_admin'];
const READABLE: BillStatus[] = [...OPEN, ...CLEARED, 'accepted'];
const MAX_CLEARED = 100;
const MAX_VENUES = 200;
// Generous outer bound; the SQL functions apply the real rules.
const MAX_TEXT_BODY = 2000;

const BILL_COLUMNS =
  'id, bill_number, venue_id, venue_name, comedian_name, venue_owner_id, status, amount_due_paise, due_at, sent_at, ' +
  'status_changed_at, revision, root_bill_id, reject_count, review_rounds, payee_upi_snapshot, clear_reason, close_reason';

type BillRow = {
  id: string;
  bill_number: string;
  venue_id: string;
  venue_name: string;
  comedian_name: string;
  venue_owner_id: string;
  status: BillStatus;
  amount_due_paise: number;
  due_at: string | null;
  sent_at: string | null;
  status_changed_at: string;
  revision: number;
  root_bill_id: string | null;
  reject_count: number;
  review_rounds: number;
  payee_upi_snapshot: string | null;
  clear_reason: string | null;
  close_reason: string | null;
};

const CONFLICT = new Set(['state_changed', 'not_escalated', 'billing_off', 'venue_not_active', 'ambiguous_venue', 'nothing_unbilled']);

function statusForCode(code: string): number {
  if (code === 'not_found') return 404;
  if (code === 'too_soon') return 429;
  return CONFLICT.has(code) ? 409 : 400;
}

function refuse(res: Response, status: number, code: string, extra: Record<string, unknown> = {}) {
  res.status(status).json({ error: code, code, ...extra });
}

function fail500(res: Response, where: string, error: { message?: string } | null) {
  console.error(`[admin-billing] ${where}:`, error?.message);
  refuse(res, 500, 'billing_request_failed');
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_TEXT_BODY;
const typed = (v: unknown, word: string) => typeof v === 'string' && v.length <= 20 && v.trim().toLowerCase() === word;
/** A real calendar date written YYYY-MM-DD (so 30 February is refused here, not by the database). */
const isDate = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

export function registerAdminBillingRoutes(app: Express, deps: AdminDeps): void {
  const { supabaseAdmin, storage } = deps;
  const limit = deps.limits.byMethod;
  const base = '/api/admin/payments';

  /** The id from the path, or null after answering 404. Also marks the answer as not cacheable. */
  function pathId(req: Request, res: Response, name = 'id'): string | null {
    res.set('Cache-Control', 'no-store');
    const id = String(req.params[name] ?? '');
    if (UUID_RE.test(id)) return id;
    refuse(res, 404, 'not_found');
    return null;
  }

  /** Runs the function and passes back its result without the `success` marker. */
  async function run(res: Response, fn: string, args: Record<string, unknown>) {
    const { data, error } = await supabaseAdmin.rpc(fn, args);
    // Raised by the 037 trigger, e.g. reopening a bill of a deactivated account.
    if (error?.message?.includes('account_deactivated')) return refuse(res, 409, 'account_deactivated');
    if (error) return fail500(res, fn, error);
    const { success, code, ...rest } = (data ?? {}) as { success?: boolean; code?: string } & Record<string, unknown>;
    if (success !== true) return refuse(res, statusForCode(code ?? 'billing_failed'), code ?? 'billing_failed', rest);
    res.status(200).json(rest);
  }

  /** Escalation reasons per bill, for every escalated open bill. */
  async function escalations(): Promise<Map<string, AdminEscalationReason[]> | null> {
    const { data, error } = await supabaseAdmin.rpc('billing_escalated_bills');
    if (error) {
      console.error('[admin-billing] escalated:', error.message);
      return null;
    }
    return new Map(((data ?? []) as { bill_id: string; reasons: AdminEscalationReason[] }[]).map((r) => [r.bill_id, r.reasons]));
  }

  async function rowsFor(bills: BillRow[], reasons: Map<string, AdminEscalationReason[]>): Promise<AdminBillRow[] | null> {
    const roots = await originalNumbers(supabaseAdmin, bills);
    if (!roots) return null;
    return bills.map((b) => ({
      id: b.id,
      bill_number: b.bill_number,
      original_bill_number: b.revision > 1 ? roots.get(b.root_bill_id ?? '') : undefined,
      revision: b.revision,
      venue_name: b.venue_name,
      comedian_name: b.comedian_name,
      status: b.status,
      amount_due_paise: b.amount_due_paise,
      due_at: b.due_at,
      sent_at: b.sent_at,
      status_changed_at: b.status_changed_at,
      reject_count: b.reject_count,
      review_rounds: b.review_rounds,
      reasons: reasons.get(b.id) ?? [],
      clear_reason: b.status === 'waived' || b.status === 'paid_offline' ? (b.clear_reason ?? undefined) : undefined,
      close_reason: b.status === 'closed_by_admin' ? (b.close_reason ?? undefined) : undefined,
    }));
  }

  // ---- bills ---------------------------------------------------------------------------------

  app.get(`${base}/escalated`, limit, async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const reasons = await escalations();
    if (!reasons) return fail500(res, 'queue', null);
    const ids = [...reasons.keys()];
    const found = ids.length
      ? await supabaseAdmin.from('bills').select(BILL_COLUMNS).in('id', ids).order('status_changed_at', { ascending: true })
      : { data: [], error: null };
    if (found.error) return fail500(res, 'queue bills', found.error);
    const out = await rowsFor((found.data ?? []) as unknown as BillRow[], reasons);
    if (!out) return fail500(res, 'queue rows', null);
    res.status(200).json(out);
  });

  // What can be reopened: bills cleared by the owner or closed by an admin, newest first.
  app.get(`${base}/cleared`, limit, async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const { data, error } = await supabaseAdmin
      .from('bills')
      .select(BILL_COLUMNS)
      .in('status', CLEARED)
      .order('status_changed_at', { ascending: false })
      .limit(MAX_CLEARED);
    if (error) return fail500(res, 'cleared', error);
    const out = await rowsFor((data ?? []) as unknown as BillRow[], new Map());
    if (!out) return fail500(res, 'cleared rows', null);
    res.status(200).json(out);
  });

  app.get(`${base}/bills/:id`, limit, async (req: Request, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    const first = await supabaseAdmin.from('bills').select(BILL_COLUMNS).eq('id', id).in('status', [...READABLE, 'superseded']).maybeSingle();
    if (first.error) return fail500(res, 'bill', first.error);
    let bill = first.data as unknown as BillRow | null;
    // An old notice or audit row may name a replaced bill: show the revision that replaced it.
    if (bill?.status === 'superseded') {
      const latest = await supabaseAdmin
        .from('bills')
        .select(BILL_COLUMNS)
        .eq('root_bill_id', bill.root_bill_id ?? bill.id)
        .in('status', READABLE)
        .order('revision', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latest.error) return fail500(res, 'latest revision', latest.error);
      bill = latest.data as unknown as BillRow | null;
    }
    if (!bill) return refuse(res, 404, 'not_found');

    const root = bill.root_bill_id ?? bill.id;
    const [reasons, thread, chain] = await Promise.all([
      escalations(),
      chainThread(supabaseAdmin, root),
      chainBills(supabaseAdmin, root, bill.revision),
    ]);
    if (!reasons || !thread || !chain) return fail500(res, 'bill detail', null);
    const chainIds = chain.map((c) => c.id);

    const [rows, changes, lines, subs, events, owner] = await Promise.all([
      rowsFor([bill], reasons),
      revisionChanges(supabaseAdmin, chain),
      supabaseAdmin
        .from('bill_lines')
        .select('id, show_date, start_time, end_time, spot_type, label, amount_paise')
        .eq('bill_id', bill.id)
        .eq('active', true)
        .order('show_date', { ascending: true })
        .order('start_time', { ascending: true }),
      supabaseAdmin
        .from('payment_submissions')
        .select(
          'id, attempt_no, revision, status, amount_paise, amount_received_paise, utr, verified_utr, submitted_at, decided_at, decision_reason, file_dup_flag, submission_files(id, deleted_at, created_at)',
        )
        .in('bill_id', chainIds)
        .order('submitted_at', { ascending: false }),
      supabaseAdmin
        .from('billing_events')
        .select('id, created_at, action, actor_role, actor_name, reason, revision')
        .in('bill_id', chainIds)
        .order('id', { ascending: true }),
      supabaseAdmin.from('users').select('name').eq('id', bill.venue_owner_id).maybeSingle(),
    ]);
    const error = lines.error ?? subs.error ?? events.error ?? owner.error;
    if (error || !rows || !changes) return fail500(res, 'bill parts', error);

    type SubRow = Omit<OwnerSubmissionView, 'duplicate_flag' | 'file_ids'> & {
      file_dup_flag: OwnerSubmissionView['duplicate_flag'];
      submission_files: { id: string; deleted_at: string | null; created_at: string }[];
    };
    const body: AdminBillDetail = {
      bill: rows[0]!,
      owner_name: (owner.data?.name as string) ?? null,
      payee_upi_id: bill.payee_upi_snapshot,
      lines: (lines.data ?? []) as AdminBillDetail['lines'],
      thread,
      changes,
      submissions: ((subs.data ?? []) as unknown as SubRow[]).map(({ file_dup_flag, submission_files, ...s }) => ({
        ...s,
        duplicate_flag: file_dup_flag,
        file_ids: submission_files
          .filter((f) => !f.deleted_at)
          .sort((a, b) => a.created_at.localeCompare(b.created_at))
          .map((f) => f.id),
      })),
      history: (events.data ?? []).map((e) => ({
        id: e.id as number,
        created_at: e.created_at as string,
        action: e.action as string,
        actor_role: e.actor_role as string | null,
        actor_name: e.actor_name as string | null,
        reason: e.reason as string | null,
        revision: e.revision as number | null,
      })),
      // For the screen only: the SQL functions decide again when the button is pressed.
      can_close: (reasons.get(bill.id)?.length ?? 0) > 0,
      can_reopen: CLEARED.includes(bill.status),
    };
    res.status(200).json(body);
  });

  // Every admin look at a payment screenshot is written to the audit log before the link exists.
  app.get(`${base}/files/:fileId/url`, limit, async (req: AuthedRequest, res: Response) => {
    const fileId = pathId(req, res, 'fileId');
    if (!fileId) return;
    if (!storage.configured()) return refuse(res, 503, 'uploads_unavailable');
    const { data, error } = await supabaseAdmin.rpc('billing_log_proof_view', { p_file_id: fileId, p_admin_id: req.userId });
    if (error) return fail500(res, 'proof view', error);
    const result = (data ?? {}) as { success?: boolean; storage_path?: string };
    if (result.success !== true || !result.storage_path) return refuse(res, 404, 'not_found');
    const url = await storage.signedUrl(result.storage_path);
    if (!url) return refuse(res, 502, 'link_failed');
    res.status(200).json({ url, expires_in: SIGNED_URL_SECONDS });
  });

  /** Body fields every bill action carries. Answers 400 itself and returns null when unusable. */
  function expected(body: Record<string, unknown>, res: Response) {
    const { expected_status: status, expected_revision: revision } = body;
    if (typeof status !== 'string' || status.length > 30 || !Number.isInteger(revision) || (revision as number) < 1 || (revision as number) > 9999) {
      refuse(res, 400, 'bad_request');
      return null;
    }
    return { p_expected_status: status, p_expected_revision: revision };
  }

  app.post(`${base}/bills/:id/close`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const state = expected(body, res);
    if (!state) return;
    if (!isText(body.reason)) return refuse(res, 400, 'invalid_reason');
    if (!typed(body.confirm, 'close')) return refuse(res, 400, 'confirmation_required');
    await run(res, 'billing_close_bill', {
      p_bill_id: id,
      p_admin_id: req.userId,
      p_reason: body.reason,
      p_confirm: body.confirm,
      ...state,
    });
  });

  app.post(`${base}/bills/:id/reopen`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const state = expected(body, res);
    if (!state) return;
    if (!isText(body.reason)) return refuse(res, 400, 'invalid_reason');
    await run(res, 'billing_reopen_bill', { p_bill_id: id, p_admin_id: req.userId, p_reason: body.reason, ...state });
  });

  // ---- venues: unbilled spots, reminder, unlock, switch ----------------------------------------

  app.get(`${base}/unbilled`, limit, async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const [venues, settings, unlocks, nudges, global] = await Promise.all([
      supabaseAdmin
        .from('venues')
        .select('id, name, city, owner_id, review_status, is_suspended')
        .eq('review_status', 'approved')
        .order('name', { ascending: true })
        .limit(MAX_VENUES),
      supabaseAdmin.from('venue_billing_settings').select('venue_id, enabled, payee_upi_id, payee_confirmed_at'),
      supabaseAdmin.from('billing_window_unlocks').select('venue_id, billable_from'),
      supabaseAdmin.from('billing_events').select('venue_id, created_at').eq('action', 'owner_nudged').order('id', { ascending: false }).limit(500),
      supabaseAdmin.from('billing_settings').select('billing_enabled, billing_start_date, unbilled_alert_days').single(),
    ]);
    const error = venues.error ?? settings.error ?? unlocks.error ?? nudges.error ?? global.error;
    if (error || !global.data) return fail500(res, 'venues', error);

    const rows = venues.data ?? [];
    const ownerIds = [...new Set(rows.map((v) => v.owner_id as string).filter(Boolean))];
    const owners = ownerIds.length
      ? await supabaseAdmin.from('users').select('id, name').in('id', ownerIds)
      : { data: [], error: null };
    if (owners.error) return fail500(res, 'owners', owners.error);
    const ownerName = new Map((owners.data ?? []).map((u) => [u.id as string, u.name as string]));
    const setting = new Map((settings.data ?? []).map((s) => [s.venue_id as string, s]));
    // For the "Payment QR" button only, so a failure just hides it.
    const qrs = await supabaseAdmin.from('venue_payment_qrs').select('venue_id').is('blocked_at', null);
    if (qrs.error) console.error('[admin-payments] qr list:', qrs.error.message);
    const withQr = new Set((qrs.data ?? []).map((q) => q.venue_id as string));
    const unlocked = new Map((unlocks.data ?? []).map((u) => [u.venue_id as string, u.billable_from as string]));
    const nudged = new Map<string, string>();
    for (const n of nudges.data ?? []) if (!nudged.has(n.venue_id as string)) nudged.set(n.venue_id as string, n.created_at as string);

    type Summary = {
      enabled: boolean;
      reason?: string;
      spots?: number;
      comedians?: number;
      total_paise?: number;
      oldest_show_date?: string | null;
      days_waiting?: number | null;
      unpriced_spots?: number;
      open_batch?: { hours_open: number } | null;
    };
    const summaries = await Promise.all(
      rows.map(async (v) => {
        if (!setting.get(v.id as string)?.enabled) return null;
        const r = await supabaseAdmin.rpc('billing_unbilled_summary', { p_venue_id: v.id });
        return r.error ? { error: r.error } : { data: r.data as Summary };
      }),
    );
    const failed = summaries.find((s) => s && 'error' in s);
    if (failed && 'error' in failed) return fail500(res, 'summary', failed.error ?? null);

    const alertDays = global.data.unbilled_alert_days as number;
    const list: AdminBillingVenue[] = rows.map((v, i) => {
      const s = setting.get(v.id as string);
      const result = summaries[i];
      const sum = result && 'data' in result ? result.data : null;
      const live = sum?.enabled ? sum : null;
      return {
        venue_id: v.id as string,
        name: v.name as string,
        city: v.city as string | null,
        owner_name: ownerName.get(v.owner_id as string) ?? null,
        suspended: v.is_suspended as boolean,
        enabled: !!s?.enabled,
        payee_set: !!(s?.payee_upi_id && s.payee_confirmed_at),
        has_qr: withQr.has(v.id as string),
        blocked_reason: sum && !sum.enabled ? (sum.reason ?? null) : null,
        spots: live?.spots ?? 0,
        comedians: live?.comedians ?? 0,
        total_paise: live?.total_paise ?? 0,
        oldest_show_date: live?.oldest_show_date ?? null,
        days_waiting: live?.days_waiting ?? null,
        sitting: (live?.days_waiting ?? 0) >= alertDays,
        unpriced_spots: live?.unpriced_spots ?? 0,
        open_batch_hours: live?.open_batch?.hours_open ?? null,
        unlocked_from: unlocked.get(v.id as string) ?? null,
        last_reminded_at: nudged.get(v.id as string) ?? null,
      };
    });
    // Longest-waiting spots first, then venues with billing on, then the rest by name.
    list.sort((a, b) => (b.days_waiting ?? -1) - (a.days_waiting ?? -1) || Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    res.status(200).json({
      billing_enabled: global.data.billing_enabled as boolean,
      billing_start_date: global.data.billing_start_date as string | null,
      venues: list,
    });
  });

  app.post(`${base}/venues/:id/nudge`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    await run(res, 'billing_nudge_owner', { p_venue_id: id, p_admin_id: req.userId });
  });

  app.post(`${base}/venues/:id/unlock`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    const { billable_from: from, reason } = (req.body ?? {}) as Record<string, unknown>;
    if (!isDate(from)) return refuse(res, 400, 'invalid_date');
    if (!isText(reason)) return refuse(res, 400, 'invalid_reason');
    await run(res, 'billing_unlock_window', { p_venue_id: id, p_billable_from: from, p_admin_id: req.userId, p_reason: reason });
  });

  app.patch(`${base}/venues/:id/settings`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    const { enabled } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof enabled !== 'boolean') return refuse(res, 400, 'bad_value');
    await run(res, 'billing_set_venue_enabled', { p_venue_id: id, p_admin_id: req.userId, p_enabled: enabled });
  });

  // ---- venues: the dues block --------------------------------------------------------------

  app.get(`${base}/venues/:id/dues`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    const overview = await duesOverview(res, supabaseAdmin, id, req.userId as string);
    if (overview) res.status(200).json(overview);
  });

  // `override` true or false fixes the switch for the owner; null hands it back.
  app.patch(`${base}/venues/:id/dues`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    const { override, confirmed } = (req.body ?? {}) as Record<string, unknown>;
    if (override !== null && typeof override !== 'boolean') return refuse(res, 400, 'bad_value');
    if (override === true) {
      const overview = await duesOverview(res, supabaseAdmin, id, req.userId as string);
      if (!overview || !confirmedSwitchOn(res, overview, confirmed)) return;
    }
    await run(res, 'billing_admin_set_dues_override', {
      p_venue_id: id,
      p_admin_id: req.userId,
      p_policy: override === null ? null : override ? 'strict' : 'lenient',
    });
  });

  // The comedian is named by id (from the list) or by email: an account blocked only through a
  // matching email appears in no list, so support has just its address to go on.
  app.post(`${base}/venues/:id/dues/exceptions`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    let comedianId = typeof body.comedian_id === 'string' && UUID_RE.test(body.comedian_id) ? body.comedian_id : null;
    if (!comedianId && typeof body.comedian_email === 'string' && body.comedian_email.length <= 320) {
      const typedEmail = body.comedian_email.trim();
      // Exact address, any letter case. The query escapes the LIKE characters, and the result is
      // compared again because the API layer also reads "*" as a wildcard.
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, email')
        .ilike('email', typedEmail.replace(/[\\%_]/g, '\\$&'))
        .eq('role', 'comedian')
        .limit(10);
      if (error) return fail500(res, 'comedian lookup', error);
      const exact = (data ?? []).filter((u) => String(u.email).toLowerCase() === typedEmail.toLowerCase());
      comedianId = exact.length === 1 ? (exact[0]!.id as string) : null;
    }
    if (!comedianId) return refuse(res, 404, 'not_found');
    await grantException(res, supabaseAdmin, id, comedianId, req.userId as string, body);
  });

  app.post(`${base}/venues/:id/dues/exceptions/:comedianId/remove`, limit, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res);
    if (!id) return;
    await revokeException(res, supabaseAdmin, id, String(req.params.comedianId), req.userId as string);
  });
}
