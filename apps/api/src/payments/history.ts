import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';
import type { BillStatus, HistoryEntry, HistoryOutcome, PaymentHistory } from '@repo/types';

// Payment history: finished bills, newest first, for the comedian, the venue owner and the admin.
// Read-only. The comedian and owner queries filter by the caller's own id; the admin route is
// authorised by the `/api/admin` default-deny guard in index.ts, so this MUST be registered after
// it. Only names, amounts, dates and the UTR are returned: no contact details and no address.
//
// Query: from, to (YYYY-MM-DD, India time, both inclusive), q (part of a name), show
// (all | paid | not_paid), offset, limit. The admin route also takes venue_id.

interface HistoryDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'comedian' | 'venue_producer') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OUTCOME: Partial<Record<BillStatus, HistoryOutcome>> = {
  accepted: 'paid_upi',
  paid_offline: 'received_outside',
  waived: 'waived',
  closed_by_admin: 'closed_by_admin',
};
// Money moved. A bill closed by an admin does not record that it did.
const PAID: BillStatus[] = ['accepted', 'paid_offline'];
const NOT_PAID: BillStatus[] = ['waived', 'closed_by_admin'];
const SHOW: Record<string, BillStatus[]> = { all: [...PAID, ...NOT_PAID], paid: PAID, not_paid: NOT_PAID };
const PAGE = 30;
const MAX_PAGE = 500;
const MAX_OFFSET = 100_000;
// The database returns at most this many rows per read, so a long history is read in batches.
const BATCH = 1000;
const IST = 'Asia/Kolkata';

type Scope =
  | { column: 'comedian_id' | 'venue_owner_id' | 'venue_id'; value: string; search: string[] }
  | { column: null; value: null; search: string[] };

interface Filters {
  statuses: BillStatus[];
  from: string | null;
  before: string | null;
  q: string | null;
  offset: number;
  limit: number;
}

function refuse(res: Response, status: number, code: string) {
  res.status(status).json({ error: code, code });
}

function fail500(res: Response, where: string, error: { message?: string } | null) {
  console.error(`[history] ${where}:`, error?.message);
  refuse(res, 500, 'billing_request_failed');
}

/** A real calendar date written YYYY-MM-DD. */
function isDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(v);
}

/** The filters from the query string, or null after answering 400. */
function filters(req: Request, res: Response): Filters | null {
  const bad = (code: string) => {
    refuse(res, 400, code);
    return null;
  };
  const one = (name: string): string | null => {
    const v = req.query[name];
    return typeof v === 'string' && v !== '' ? v : null;
  };
  const statuses = SHOW[one('show') ?? 'all'];
  if (!statuses) return bad('bad_value');
  const from = one('from');
  const to = one('to');
  if ((from && !isDate(from)) || (to && !isDate(to)) || (from && to && from > to)) return bad('invalid_date');
  const whole = (name: string, fallback: number, max: number) => {
    const v = one(name);
    if (v === null) return fallback;
    return /^\d{1,6}$/.test(v) && Number(v) <= max ? Number(v) : null;
  };
  const offset = whole('offset', 0, MAX_OFFSET);
  const limit = whole('limit', PAGE, MAX_PAGE);
  if (offset === null || limit === null || limit < 1) return bad('bad_value');
  // "*" is a wildcard to the API layer and cannot be escaped, so it is dropped.
  // Commas, brackets and quotes would break the two-column filter, so they are too.
  const q = (one('q') ?? '').slice(0, 100).replace(/[*,()"]/g, '').trim();
  // The day after `to`, so the whole of `to` is included.
  const before = to ? new Date(new Date(`${to}T00:00:00Z`).getTime() + 864e5).toISOString().slice(0, 10) : null;
  return { statuses, from, before, q: q || null, offset, limit };
}

const istMonth = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: IST }).slice(0, 7);

export function registerPaymentHistoryRoutes(app: Express, deps: HistoryDeps): void {
  const { requireUser, requireRole, supabaseAdmin, limits } = deps;

  function query(scope: Scope, f: Filters, columns: string) {
    let q = supabaseAdmin.from('bills').select(columns).in('status', f.statuses);
    if (scope.column) q = q.eq(scope.column, scope.value);
    if (f.from) q = q.gte('status_changed_at', `${f.from}T00:00:00+05:30`);
    if (f.before) q = q.lt('status_changed_at', `${f.before}T00:00:00+05:30`);
    if (f.q) {
      const pattern = `%${f.q.replace(/[\\%_]/g, '\\$&')}%`;
      q =
        scope.search.length === 1
          ? q.ilike(scope.search[0]!, pattern)
          : // Quoted, so the value is read as text inside the filter list.
            q.or(scope.search.map((c) => `${c}.ilike."${pattern.replace(/\\/g, '\\\\')}"`).join(','));
    }
    return q.order('status_changed_at', { ascending: false }).order('id', { ascending: false });
  }

  // One read gives the page, the totals and the UTRs.
  async function send(res: Response, scope: Scope, f: Filters) {
    type Row = {
      id: string;
      bill_number: string;
      venue_name: string;
      comedian_name: string;
      status: BillStatus;
      amount_due_paise: number;
      status_changed_at: string;
      payment_submissions: { status: string; utr: string | null; verified_utr: string | null; submitted_at: string }[] | null;
    };
    const columns =
      'id, bill_number, venue_name, comedian_name, status, amount_due_paise, status_changed_at, ' +
      'payment_submissions(status, utr, verified_utr, submitted_at)';
    const rows: Row[] = [];
    for (let start = 0; ; start += BATCH) {
      const part = await query(scope, f, columns).range(start, start + BATCH - 1);
      if (part.error) return fail500(res, 'bills', part.error);
      const found = (part.data ?? []) as unknown as Row[];
      rows.push(...found);
      if (found.length < BATCH) break;
    }

    let paidCount = 0;
    let paidPaise = 0;
    const months = new Map<string, number>();
    for (const r of rows) {
      const paid = PAID.includes(r.status) ? r.amount_due_paise : 0;
      if (PAID.includes(r.status)) paidCount += 1;
      paidPaise += paid;
      const month = istMonth(r.status_changed_at);
      months.set(month, (months.get(month) ?? 0) + paid);
    }

    const entries: HistoryEntry[] = rows.slice(f.offset, f.offset + f.limit).map((r) => {
      const s = r.status === 'accepted' ? r.payment_submissions?.find((p) => p.status === 'accepted') : undefined;
      return {
        bill_id: r.id,
        bill_number: r.bill_number,
        venue_name: r.venue_name,
        comedian_name: r.comedian_name,
        outcome: OUTCOME[r.status]!,
        amount_paise: r.amount_due_paise,
        settled_at: r.status_changed_at,
        submitted_at: s?.submitted_at ?? null,
        // What the owner read off their bank statement wins over what the comedian typed.
        utr: s?.verified_utr ?? s?.utr ?? null,
      };
    });
    const next = f.offset + entries.length;
    const body: PaymentHistory = {
      entries,
      count: rows.length,
      paid_count: paidCount,
      paid_paise: paidPaise,
      months: [...months].map(([month, paid_paise]) => ({ month, paid_paise })),
      next_offset: entries.length > 0 && next < rows.length ? next : null,
    };
    res.status(200).json(body);
  }

  async function answer(req: Request, res: Response, scope: Scope) {
    res.set('Cache-Control', 'no-store');
    const f = filters(req, res);
    if (f) await send(res, scope, f);
  }

  app.get('/api/me/history', requireUser, requireRole('comedian'), limits.byMethod, (req: AuthedRequest, res: Response) =>
    answer(req, res, { column: 'comedian_id', value: req.userId as string, search: ['venue_name'] }),
  );

  app.get('/api/owner/billing/history', requireUser, requireRole('venue_producer'), limits.byMethod, (req: AuthedRequest, res: Response) =>
    answer(req, res, { column: 'venue_owner_id', value: req.userId as string, search: ['comedian_name'] }),
  );

  // Under the /api/admin guard. Without venue_id it covers every venue.
  app.get('/api/admin/payments/history', limits.byMethod, async (req: AuthedRequest, res: Response) => {
    const venue = req.query.venue_id;
    const search = ['comedian_name', 'venue_name'];
    if (venue === undefined || venue === '') return answer(req, res, { column: null, value: null, search });
    if (typeof venue !== 'string' || !UUID_RE.test(venue)) return refuse(res, 404, 'not_found');
    return answer(req, res, { column: 'venue_id', value: venue, search });
  });
}
