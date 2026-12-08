import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';

// Review of a bill (Step 7): the comedian asks for a review or for the admin; the venue owner
// replies, revises or clears. The SQL functions in migration 034b are the authority on who may act,
// the bill state, the caps and the text rules; they answer not_found for a bill that is not the
// caller's. The routes check the shape of the body and, a second time, the typed words. No amount is
// ever read from the client. There is no admin route here.

interface ReviewDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'comedian' | 'venue_producer') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Generous outer bounds; the SQL functions apply the real rules.
const MAX_TEXT_BODY = 2000;
const MAX_LINES_BODY = 200;

const CONFLICT = new Set([
  'state_changed',
  'rounds_exhausted',
  'not_yet',
  'revisions_exhausted',
  'already_reinstated',
  'source_not_billable',
  'last_line',
  'nothing_to_pay',
  'billing_off',
  'venue_not_active',
  'ambiguous_venue',
]);

function statusForCode(code: string): number {
  if (code === 'not_found') return 404;
  if (code === 'cooldown') return 429;
  return CONFLICT.has(code) ? 409 : 400;
}

function refuse(res: Response, status: number, code: string, extra: Record<string, unknown> = {}) {
  res.status(status).json({ error: code, code, ...extra });
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_TEXT_BODY;

/** The same rule as the SQL functions: short, and equal to the word ignoring case and outer spaces. */
const typed = (v: unknown, word: string) => typeof v === 'string' && v.length <= 20 && v.trim().toLowerCase() === word;

export function registerBillReviewRoutes(app: Express, deps: ReviewDeps): void {
  const { requireUser, requireRole, supabaseAdmin } = deps;
  const comedian: RequestHandler[] = [requireUser, requireRole('comedian'), deps.limits.byMethod];
  const owner: RequestHandler[] = [requireUser, requireRole('venue_producer'), deps.limits.byMethod];

  /** What every action needs. Answers 404 or 400 itself and returns null when unusable. */
  function input(req: AuthedRequest, res: Response) {
    res.set('Cache-Control', 'no-store');
    const billId = String(req.params.id ?? '');
    if (!UUID_RE.test(billId)) {
      refuse(res, 404, 'not_found');
      return null;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { expected_status: status, expected_revision: revision } = body;
    if (typeof status !== 'string' || status.length > 30 || !Number.isInteger(revision) || (revision as number) < 1 || (revision as number) > 9999) {
      refuse(res, 400, 'bad_request');
      return null;
    }
    return {
      body,
      args: { p_bill_id: billId, p_actor_id: req.userId, p_expected_status: status, p_expected_revision: revision },
    };
  }

  /** Runs the function and passes back its result without the `success` marker. */
  async function run(res: Response, fn: string, args: Record<string, unknown>) {
    const { data, error } = await supabaseAdmin.rpc(fn, args);
    if (error) {
      console.error(`[bill-review] ${fn}:`, error.message);
      return refuse(res, 500, 'billing_request_failed');
    }
    const { success, code, ...rest } = (data ?? {}) as { success?: boolean; code?: string } & Record<string, unknown>;
    if (success !== true) return refuse(res, statusForCode(code ?? 'billing_failed'), code ?? 'billing_failed', rest);
    res.status(200).json(rest);
  }

  // ---- comedian ------------------------------------------------------------------------------

  app.post('/api/me/bills/:id/review', ...comedian, async (req: AuthedRequest, res: Response) => {
    const i = input(req, res);
    if (!i) return;
    const { message } = i.body;
    if (!isText(message)) return refuse(res, 400, 'invalid_message');
    await run(res, 'billing_request_review', { ...i.args, p_message: message });
  });

  app.post('/api/me/bills/:id/ask-admin', ...comedian, async (req: AuthedRequest, res: Response) => {
    const i = input(req, res);
    if (!i) return;
    await run(res, 'billing_request_admin_look', i.args);
  });

  // ---- venue owner ---------------------------------------------------------------------------

  const base = '/api/owner/billing/bills/:id';

  app.post(`${base}/reply`, ...owner, async (req: AuthedRequest, res: Response) => {
    const i = input(req, res);
    if (!i) return;
    const { message } = i.body;
    if (!isText(message)) return refuse(res, 400, 'invalid_message');
    await run(res, 'billing_answer_review', { ...i.args, p_reply: message });
  });

  app.post(`${base}/revise`, ...owner, async (req: AuthedRequest, res: Response) => {
    const i = input(req, res);
    if (!i) return;
    const { cancel = [], add_back: addBack = [], note, confirm } = i.body;
    if (!Array.isArray(cancel) || !Array.isArray(addBack) || cancel.length > MAX_LINES_BODY || addBack.length > MAX_LINES_BODY) {
      return refuse(res, 400, 'bad_lines');
    }
    const lines: { line_id: string; category: string | null; note: string | null }[] = [];
    for (const item of cancel as unknown[]) {
      const c = (item ?? {}) as Record<string, unknown>;
      if (typeof c.line_id !== 'string' || !UUID_RE.test(c.line_id)) return refuse(res, 400, 'bad_lines');
      if (c.category != null && !isText(c.category)) return refuse(res, 400, 'bad_category');
      if (c.note != null && !isText(c.note)) return refuse(res, 400, 'line_note_required');
      lines.push({ line_id: c.line_id, category: (c.category as string) ?? null, note: (c.note as string) ?? null });
    }
    if (!addBack.every((id) => typeof id === 'string' && UUID_RE.test(id))) return refuse(res, 400, 'bad_lines');
    if (!isText(note)) return refuse(res, 400, 'note_required');
    if (lines.length > 0 && !typed(confirm, 'cancel')) return refuse(res, 400, 'confirmation_required');
    await run(res, 'billing_revise_bill', {
      ...i.args,
      p_cancel: lines,
      p_reinstate: addBack,
      p_note: note,
      p_confirm: typeof confirm === 'string' ? confirm : null,
    });
  });

  app.post(`${base}/clear`, ...owner, async (req: AuthedRequest, res: Response) => {
    const i = input(req, res);
    if (!i) return;
    const { action, reason, confirm } = i.body;
    if (action !== 'waive' && action !== 'received') return refuse(res, 400, 'bad_action');
    if (!isText(reason)) return refuse(res, 400, 'invalid_reason');
    if (!typed(confirm, action)) return refuse(res, 400, 'confirmation_required');
    await run(res, 'billing_clear_bill', { ...i.args, p_action: action, p_reason: reason, p_confirm: confirm });
  });
}
