import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';
import type {
  BillingCoverageKind,
  OwnerBatchResponse,
  OwnerBillingInactiveReason,
  OwnerBillingSettingsView,
  OwnerCoveragePreview,
  OwnerDraftBillView,
  OwnerHeldComedian,
  OwnerUnbilledSummary,
} from '@repo/types';

// Owner billing routes (Step 3). Every route resolves the caller's own venue (or passes the
// caller's id to a SQL function that checks ownership itself) and answers 404 for anything that
// is not theirs. Amounts are never read from the request. The SQL functions in migration 032 are
// the authority; the checks here are a first line and give clear status codes.

interface OwnerDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'venue_producer') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COVERAGE_KINDS: BillingCoverageKind[] = ['week', 'all_unbilled', 'range'];
const CANCEL_CATEGORIES = ['paid_earlier', 'negotiated', 'no_show_waived', 'show_not_held', 'price_error', 'other'];
const NOTE_MAX = 300;

/** The typed word, compared the way the SQL does: surrounding spaces and case ignored. */
function typedMatches(value: unknown, word: string): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === word;
}

function statusForCode(code: string): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'state_changed':
    case 'batch_open':
    case 'billing_off':
    case 'venue_not_active':
    case 'ambiguous_venue':
    case 'nothing_to_bill':
    case 'nothing_to_send':
    case 'review_needed':
    case 'payee_missing':
    case 'source_not_billable':
      return 409;
    default:
      return 400; // confirmation_required, bad_*, invalid_*, note_required, ...
  }
}

/** Turns a SQL result `{success:false, code, ...}` into an HTTP error. Returns true if it answered. */
function answerIfFailed(res: Response, result: unknown): boolean {
  const r = result as { success?: boolean; code?: string } | null;
  if (r && r.success === true) return false;
  const { success: _s, code, ...rest } = (r ?? {}) as Record<string, unknown>;
  const c = typeof code === 'string' ? code : 'billing_failed';
  res.status(statusForCode(c)).json({ error: c, code: c, ...rest });
  return true;
}

function fail500(res: Response, where: string, error: { message?: string } | null) {
  console.error(`[owner-billing] ${where}:`, error?.message);
  res.status(500).json({ error: 'billing_request_failed' });
}

/** Today in India time, as YYYY-MM-DD. */
function todayIst(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The previous Monday to Sunday in India time. The client never sends these dates. */
function lastWeekIst(): { from: string; to: string } {
  const today = todayIst();
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  const isoDow = dow === 0 ? 7 : dow;
  const monday = addDays(today, -(isoDow - 1));
  return { from: addDays(monday, -7), to: addDays(monday, -1) };
}

export function registerOwnerBillingRoutes(app: Express, deps: OwnerDeps): void {
  const { requireUser, requireRole, supabaseAdmin } = deps;
  const guard: RequestHandler[] = [requireUser, requireRole('venue_producer'), deps.limits.byMethod];
  const base = '/api/owner/billing';

  type Venue = { id: string; name: string };

  /** The caller's own venue. One venue per owner: more than one is refused, never guessed. */
  async function ownVenue(
    req: AuthedRequest,
    res: Response,
  ): Promise<Venue | null> {
    const { data, error } = await supabaseAdmin
      .from('venues')
      .select('id, name')
      .eq('owner_id', req.userId as string)
      .limit(2);
    if (error) {
      fail500(res, 'venue lookup', error);
      return null;
    }
    if (!data || data.length === 0) {
      res.status(404).json({ error: 'not_found', code: 'not_found' });
      return null;
    }
    if (data.length > 1) {
      res.status(409).json({ error: 'ambiguous_venue', code: 'ambiguous_venue' });
      return null;
    }
    return data[0] as Venue;
  }

  function badRequest(res: Response, code: string) {
    res.status(400).json({ error: code, code });
  }

  function pathId(req: Request, res: Response, name: string): string | null {
    const id = String(req.params[name] ?? '');
    if (!UUID_RE.test(id)) {
      // A malformed id can never be theirs.
      res.status(404).json({ error: 'not_found', code: 'not_found' });
      return null;
    }
    return id;
  }

  // ---- settings ---------------------------------------------------------------------------

  app.get(`${base}/settings`, ...guard, async (req: AuthedRequest, res: Response) => {
    const venue = await ownVenue(req, res);
    if (!venue) return;

    const [{ data: vs, error: e1 }, { data: gs, error: e2 }, summary] = await Promise.all([
      supabaseAdmin
        .from('venue_billing_settings')
        .select('payee_upi_id, payee_name, utr_required, due_days')
        .eq('venue_id', venue.id)
        .maybeSingle(),
      supabaseAdmin.from('billing_settings').select('due_days').limit(1).maybeSingle(),
      supabaseAdmin.rpc('billing_unbilled_summary', { p_venue_id: venue.id }),
    ]);
    if (e1 || e2 || summary.error) {
      fail500(res, 'settings', e1 ?? e2 ?? summary.error);
      return;
    }
    const s = summary.data as { success?: boolean; enabled?: boolean; reason?: OwnerBillingInactiveReason };
    const body: OwnerBillingSettingsView = {
      venue_id: venue.id,
      venue_name: venue.name,
      active: s?.enabled === true,
      reason: s?.enabled === true ? null : (s?.reason ?? 'billing_off'),
      payee_upi_id: vs?.payee_upi_id ?? null,
      payee_name: vs?.payee_name ?? null,
      utr_required: vs?.utr_required ?? false,
      due_days: vs?.due_days ?? gs?.due_days ?? 7,
    };
    res.status(200).json(body);
  });

  app.patch(`${base}/payee`, ...guard, async (req: AuthedRequest, res: Response) => {
    const venue = await ownVenue(req, res);
    if (!venue) return;
    const { upi_id, payee_name, confirmed } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof upi_id !== 'string' || typeof payee_name !== 'string') return badRequest(res, 'invalid_upi');
    if (confirmed !== true) return badRequest(res, 'confirmation_required');
    const { data, error } = await supabaseAdmin.rpc('billing_set_payee', {
      p_venue_id: venue.id,
      p_actor_id: req.userId,
      p_upi_id: upi_id,
      p_name: payee_name,
      p_confirmed: true,
    });
    if (error) return fail500(res, 'set payee', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json(data);
  });

  app.patch(`${base}/utr-setting`, ...guard, async (req: AuthedRequest, res: Response) => {
    const venue = await ownVenue(req, res);
    if (!venue) return;
    const { utr_required } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof utr_required !== 'boolean') return badRequest(res, 'bad_kind');
    const { data, error } = await supabaseAdmin.rpc('billing_set_utr_required', {
      p_venue_id: venue.id,
      p_actor_id: req.userId,
      p_required: utr_required,
    });
    if (error) return fail500(res, 'set utr', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json(data);
  });

  app.patch(`${base}/due-days`, ...guard, async (req: AuthedRequest, res: Response) => {
    const venue = await ownVenue(req, res);
    if (!venue) return;
    const { due_days } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof due_days !== 'number' || !Number.isInteger(due_days)) return badRequest(res, 'invalid_due_days');
    const { data, error } = await supabaseAdmin.rpc('billing_set_due_days', {
      p_venue_id: venue.id,
      p_actor_id: req.userId,
      p_due_days: due_days,
    });
    if (error) return fail500(res, 'set due days', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json(data);
  });

  // ---- unbilled summary and coverage previews ---------------------------------------------

  app.get(`${base}/unbilled`, ...guard, async (req: AuthedRequest, res: Response) => {
    const venue = await ownVenue(req, res);
    if (!venue) return;

    const { data: sum, error } = await supabaseAdmin.rpc('billing_unbilled_summary', { p_venue_id: venue.id });
    if (error) return fail500(res, 'unbilled summary', error);
    const summary = sum as ({ success: boolean } & OwnerUnbilledSummary) | null;
    if (!summary || summary.success !== true) {
      answerIfFailed(res, summary);
      return;
    }

    // The three coverage previews. Each is computed the same way `billing_open_batch` counts:
    // comedians whose priced spots add up to more than 0.
    const previews: OwnerCoveragePreview[] = [];
    if (summary.enabled) {
      const week = lastWeekIst();
      const today = todayIst();
      const reqKind = typeof req.query.kind === 'string' ? req.query.kind : null;
      const from = typeof req.query.from === 'string' ? req.query.from : null;
      const to = typeof req.query.to === 'string' ? req.query.to : null;

      const wanted: { kind: BillingCoverageKind; from: string | null; to: string | null }[] = [
        { kind: 'week', from: week.from, to: week.to },
        { kind: 'all_unbilled', from: null, to: null },
      ];
      if (reqKind === 'range') {
        if (!from || !to || !DATE_RE.test(from) || !DATE_RE.test(to) || from > to || to > today) {
          return badRequest(res, 'bad_range');
        }
        wanted.push({ kind: 'range', from, to });
      }

      const until = new Date().toISOString();
      for (const w of wanted) {
        const { data, error: e } = await supabaseAdmin.rpc('billing_int_eligible', {
          p_venue_id: venue.id,
          p_from: w.from,
          p_to: w.to,
          p_until: until,
        });
        if (e) return fail500(res, 'preview', e);
        const rows = (data ?? []) as { comedian_id: string; amount_paise: number; unpriced: boolean }[];
        const unpriced = rows.filter((r) => r.unpriced).length;
        const byComedian = new Map<string, { spots: number; total: number }>();
        for (const r of rows) {
          if (r.unpriced) continue;
          const c = byComedian.get(r.comedian_id) ?? { spots: 0, total: 0 };
          c.spots += 1;
          c.total += r.amount_paise;
          byComedian.set(r.comedian_id, c);
        }
        let comedians = 0;
        let spots = 0;
        let total = 0;
        for (const c of byComedian.values()) {
          if (c.total > 0) {
            comedians += 1;
            spots += c.spots;
            total += c.total;
          }
        }
        previews.push({
          kind: w.kind,
          from: w.from,
          to: w.to,
          comedians,
          spots,
          total_paise: total,
          unpriced_spots: unpriced,
        });
      }
    }

    const { success: _ok, ...rest } = summary;
    res.status(200).json({ summary: rest, previews });
  });

  // ---- the open batch ---------------------------------------------------------------------

  app.get(`${base}/batch`, ...guard, async (req: AuthedRequest, res: Response) => {
    const venue = await ownVenue(req, res);
    if (!venue) return;
    const userId = req.userId as string;

    const { data: sum, error: eSum } = await supabaseAdmin.rpc('billing_unbilled_summary', { p_venue_id: venue.id });
    if (eSum) return fail500(res, 'batch summary', eSum);
    const summary = sum as ({ success: boolean } & OwnerUnbilledSummary) | null;
    if (!summary || summary.success !== true) {
      answerIfFailed(res, summary);
      return;
    }
    if (!summary.enabled) {
      const body: OwnerBatchResponse = {
        active: false,
        reason: summary.reason ?? 'billing_off',
        batch: null,
      };
      res.status(200).json(body);
      return;
    }

    const { data: batchRow, error: eB } = await supabaseAdmin
      .from('billing_batches')
      .select('id, coverage_kind, covers_from, covers_to, created_at')
      .eq('venue_id', venue.id)
      .eq('status', 'open')
      .maybeSingle();
    if (eB) return fail500(res, 'batch read', eB);
    if (!batchRow) {
      const body: OwnerBatchResponse = { active: true, reason: null, batch: null };
      res.status(200).json(body);
      return;
    }

    // Always sync first, so the owner sees the current state and the fingerprint matches it.
    const { data: sync, error: eS } = await supabaseAdmin.rpc('billing_sync_batch', {
      p_batch_id: batchRow.id,
      p_actor_id: userId,
    });
    if (eS) return fail500(res, 'batch sync', eS);
    if (answerIfFailed(res, sync)) return;
    const s = sync as { fingerprint: string; flagged_bills: number; unpriced_spots: number };

    const { data: bills, error: eBills } = await supabaseAdmin
      .from('bills')
      .select('id, comedian_id, comedian_name, needs_review')
      .eq('batch_id', batchRow.id)
      .eq('status', 'draft')
      .order('comedian_name', { ascending: true });
    if (eBills) return fail500(res, 'bills read', eBills);

    const billIds = (bills ?? []).map((b) => b.id as string);
    const { data: lines, error: eL } = billIds.length
      ? await supabaseAdmin
          .from('bill_lines')
          .select(
            'id, bill_id, show_date, start_time, end_time, label, spot_type, amount_paise, active, removed_category, removed_reason, source_changed_at',
          )
          .in('bill_id', billIds)
          .order('show_date', { ascending: true })
          .order('start_time', { ascending: true })
      : { data: [], error: null };
    if (eL) return fail500(res, 'lines read', eL);

    const heldBy = new Map<string, OwnerHeldComedian['reason']>();
    for (const h of summary.held ?? []) heldBy.set(h.comedian_id, h.reason);

    let activeSpots = 0;
    let totalPaise = 0;
    const outBills: OwnerDraftBillView[] = (bills ?? []).map((b) => {
      const own = (lines ?? []).filter((l) => l.bill_id === b.id);
      const active = own.filter((l) => l.active);
      const activeTotal = active.reduce((n, l) => n + (l.amount_paise as number), 0);
      activeSpots += active.length;
      totalPaise += activeTotal;
      const dates = active.map((l) => l.show_date as string).sort();
      return {
        id: b.id as string,
        comedian_id: b.comedian_id as string,
        comedian_name: b.comedian_name as string,
        needs_review: b.needs_review as boolean,
        active_total_paise: activeTotal,
        covers_from: dates[0] ?? null,
        covers_to: dates[dates.length - 1] ?? null,
        held_reason: heldBy.get(b.comedian_id as string) ?? null,
        lines: own.map((l) => ({
          id: l.id as string,
          show_date: l.show_date as string,
          start_time: l.start_time as string,
          end_time: l.end_time as string,
          label: l.label as string,
          spot_type: l.spot_type as string,
          amount_paise: l.amount_paise as number,
          active: l.active as boolean,
          removed_category: (l.removed_category ?? null) as OwnerDraftBillView['lines'][number]['removed_category'],
          removed_reason: (l.removed_reason ?? null) as string | null,
          flagged: l.source_changed_at != null,
        })),
      };
    });

    const body: OwnerBatchResponse = {
      active: true,
      reason: null,
      batch: {
        id: batchRow.id as string,
        coverage_kind: batchRow.coverage_kind as BillingCoverageKind,
        covers_from: (batchRow.covers_from ?? null) as string | null,
        covers_to: (batchRow.covers_to ?? null) as string | null,
        created_at: batchRow.created_at as string,
        fingerprint: s.fingerprint,
        flagged_bills: s.flagged_bills,
        unpriced_spots: s.unpriced_spots,
        active_spots: activeSpots,
        total_paise: totalPaise,
        bills: outBills,
      },
    };
    res.status(200).json(body);
  });

  app.post(`${base}/batches`, ...guard, async (req: AuthedRequest, res: Response) => {
    const venue = await ownVenue(req, res);
    if (!venue) return;
    const { kind, from, to } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof kind !== 'string' || !COVERAGE_KINDS.includes(kind as BillingCoverageKind)) {
      return badRequest(res, 'bad_kind');
    }
    // The week and all-unbilled presets send no dates: the server decides them.
    let pFrom: string | null = null;
    let pTo: string | null = null;
    if (kind === 'range') {
      if (typeof from !== 'string' || typeof to !== 'string' || !DATE_RE.test(from) || !DATE_RE.test(to)) {
        return badRequest(res, 'bad_range');
      }
      if (from > to || to > todayIst()) return badRequest(res, 'bad_range');
      pFrom = from;
      pTo = to;
    }
    const { data, error } = await supabaseAdmin.rpc('billing_open_batch', {
      p_venue_id: venue.id,
      p_actor_id: req.userId,
      p_kind: kind,
      p_from: pFrom,
      p_to: pTo,
    });
    if (error) return fail500(res, 'open batch', error);
    if (answerIfFailed(res, data)) return;
    res.status(201).json(data);
  });

  app.post(`${base}/batches/:id/discard`, ...guard, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res, 'id');
    if (!id) return;
    const { data, error } = await supabaseAdmin.rpc('billing_discard_batch', {
      p_batch_id: id,
      p_actor_id: req.userId,
    });
    if (error) return fail500(res, 'discard batch', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json(data);
  });

  app.post(`${base}/batches/:id/send`, ...guard, async (req: AuthedRequest, res: Response) => {
    const id = pathId(req, res, 'id');
    if (!id) return;
    const { fingerprint, ack_review } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof fingerprint !== 'string' || fingerprint.length === 0 || fingerprint.length > 64) {
      return badRequest(res, 'fingerprint_required');
    }
    const { data, error } = await supabaseAdmin.rpc('billing_send_bills', {
      p_batch_id: id,
      p_actor_id: req.userId,
      p_expected_fingerprint: fingerprint,
      p_ack_review: ack_review === true,
    });
    if (error) return fail500(res, 'send bills', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json(data);
  });

  // ---- fees -------------------------------------------------------------------------------

  app.post(`${base}/lines/:lineId/cancel`, ...guard, async (req: AuthedRequest, res: Response) => {
    const lineId = pathId(req, res, 'lineId');
    if (!lineId) return;
    const { category, note, confirm } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof category !== 'string' || !CANCEL_CATEGORIES.includes(category)) return badRequest(res, 'bad_category');
    if (note != null && (typeof note !== 'string' || note.length > NOTE_MAX)) return badRequest(res, 'note_required');
    // Second check of the typed word; the SQL function checks it again.
    if (!typedMatches(confirm, 'cancel')) return badRequest(res, 'confirmation_required');
    const { data, error } = await supabaseAdmin.rpc('billing_cancel_line', {
      p_line_id: lineId,
      p_actor_id: req.userId,
      p_category: category,
      p_note: typeof note === 'string' ? note : null,
      p_confirm: confirm,
    });
    if (error) return fail500(res, 'cancel line', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json(data);
  });

  app.post(`${base}/lines/:lineId/restore`, ...guard, async (req: AuthedRequest, res: Response) => {
    const lineId = pathId(req, res, 'lineId');
    if (!lineId) return;
    const { data, error } = await supabaseAdmin.rpc('billing_restore_line', {
      p_line_id: lineId,
      p_actor_id: req.userId,
    });
    if (error) return fail500(res, 'restore line', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json(data);
  });
}
