import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';
import type { ComedianDuesStatus, DuesOverview, DuesPerson, DuesPolicy } from '@repo/types';

// The dues block (Step 9): the owner's switch and exceptions, and the comedian's "am I blocked
// here?". The functions in migrations 036 and 036b are the authority, and the database trigger
// does the blocking; these routes only read and change settings. The admin routes in admin.ts
// share the helpers below.

interface DuesDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'comedian' | 'venue_producer') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REASON_BODY = 2000;

function refuse(res: Response, status: number, code: string, extra: Record<string, unknown> = {}) {
  res.status(status).json({ error: code, code, ...extra });
}

function fail500(res: Response, where: string, error: { message?: string } | null) {
  console.error(`[dues] ${where}:`, error?.message);
  refuse(res, 500, 'billing_request_failed');
}

/** Runs a function that answers `{success, code?, ...}` and passes the rest back. */
async function run(res: Response, db: SupabaseClient, fn: string, args: Record<string, unknown>) {
  const { data, error } = await db.rpc(fn, args);
  if (error) return fail500(res, fn, error);
  const { success, code, ...rest } = (data ?? {}) as { success?: boolean; code?: string } & Record<string, unknown>;
  if (success === true) return void res.status(200).json(rest);
  const c = code ?? 'billing_failed';
  refuse(res, c === 'not_found' ? 404 : c === 'locked' ? 409 : 400, c, rest);
}

/** Who owes at a venue and how the switch stands. Answers the error itself and returns null. */
export async function duesOverview(res: Response, db: SupabaseClient, venueId: string, actorId: string): Promise<DuesOverview | null> {
  const [overview, global, venue] = await Promise.all([
    db.rpc('billing_dues_overview', { p_venue_id: venueId, p_actor_id: actorId }),
    db.from('billing_settings').select('billing_enabled').single(),
    db.from('venue_billing_settings').select('enabled').eq('venue_id', venueId).maybeSingle(),
  ]);
  const error = overview.error ?? global.error ?? venue.error;
  if (error) {
    fail500(res, 'overview', error);
    return null;
  }
  const data = overview.data as {
    success?: boolean;
    owner_choice: DuesPolicy | null;
    admin_override: DuesPolicy | null;
    effective: DuesPolicy;
    people: DuesPerson[];
  };
  if (data?.success !== true) {
    refuse(res, 404, 'not_found');
    return null;
  }
  return {
    billing_on: !!(global.data?.billing_enabled && venue.data?.enabled),
    owner_choice: data.owner_choice,
    admin_override: data.admin_override,
    block_on: data.effective === 'strict',
    would_block: data.people.filter((p) => p.bills > 0 && !p.exception).length,
    people: data.people,
  };
}

/**
 * Turning the block on when it would stop someone at once needs `confirmed: true`; the answer
 * says how many. Returns false after answering.
 */
export function confirmedSwitchOn(res: Response, overview: DuesOverview, confirmed: unknown): boolean {
  if (!overview.billing_on || overview.block_on || overview.would_block === 0 || confirmed === true) return true;
  refuse(res, 409, 'confirmation_required', { would_block: overview.would_block });
  return false;
}

/** The end of a calendar day in India, or undefined when the text is not a real date. */
function endOfDayIst(ymd: unknown): string | undefined {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return undefined;
  const day = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || !day.toISOString().startsWith(ymd)) return undefined;
  return `${ymd}T23:59:59+05:30`;
}

/** `{reason, expires_on?}` for a new exception of a known comedian. */
export async function grantException(
  res: Response,
  db: SupabaseClient,
  venueId: string,
  comedianId: string,
  actorId: string,
  body: Record<string, unknown>,
) {
  const { reason, expires_on: on } = body;
  if (typeof reason !== 'string' || reason.length > MAX_REASON_BODY) return refuse(res, 400, 'invalid_reason');
  const until = on === undefined || on === null ? null : endOfDayIst(on);
  if (until === undefined) return refuse(res, 400, 'invalid_date');
  await run(res, db, 'billing_grant_exception', {
    p_venue_id: venueId,
    p_comedian_id: comedianId,
    p_actor_id: actorId,
    p_reason: reason,
    p_expires_at: until,
  });
}

export async function revokeException(res: Response, db: SupabaseClient, venueId: string, comedianId: string, actorId: string) {
  if (!UUID_RE.test(comedianId)) return refuse(res, 404, 'not_found');
  await run(res, db, 'billing_revoke_exception', { p_venue_id: venueId, p_comedian_id: comedianId, p_actor_id: actorId });
}

export function registerDuesRoutes(app: Express, deps: DuesDeps): void {
  const { requireUser, requireRole, supabaseAdmin: db, limits } = deps;
  const owner: RequestHandler[] = [requireUser, requireRole('venue_producer'), limits.byMethod];
  const base = '/api/owner/billing/dues';

  /** The caller's own venue. More than one is refused, never guessed. */
  async function ownVenue(req: AuthedRequest, res: Response): Promise<string | null> {
    res.set('Cache-Control', 'no-store');
    const { data, error } = await db.from('venues').select('id').eq('owner_id', req.userId as string).limit(2);
    if (error) fail500(res, 'venue lookup', error);
    else if (!data || data.length === 0) refuse(res, 404, 'not_found');
    else if (data.length > 1) refuse(res, 409, 'ambiguous_venue');
    else return data[0]!.id as string;
    return null;
  }

  app.get(base, ...owner, async (req: AuthedRequest, res: Response) => {
    const venueId = await ownVenue(req, res);
    if (!venueId) return;
    const overview = await duesOverview(res, db, venueId, req.userId as string);
    if (overview) res.status(200).json(overview);
  });

  app.patch(base, ...owner, async (req: AuthedRequest, res: Response) => {
    const venueId = await ownVenue(req, res);
    if (!venueId) return;
    const { block, confirmed } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof block !== 'boolean') return refuse(res, 400, 'bad_value');
    if (block) {
      const overview = await duesOverview(res, db, venueId, req.userId as string);
      // A switch locked by the admin answers "locked" below, not a confirmation prompt.
      if (!overview || (!overview.admin_override && !confirmedSwitchOn(res, overview, confirmed))) return;
    }
    await run(res, db, 'billing_set_dues_policy', {
      p_venue_id: venueId,
      p_actor_id: req.userId,
      p_policy: block ? 'strict' : 'lenient',
    });
  });

  app.post(`${base}/exceptions`, ...owner, async (req: AuthedRequest, res: Response) => {
    const venueId = await ownVenue(req, res);
    if (!venueId) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const comedianId = body.comedian_id;
    if (typeof comedianId !== 'string' || !UUID_RE.test(comedianId)) return refuse(res, 404, 'not_found');
    await grantException(res, db, venueId, comedianId, req.userId as string, body);
  });

  app.post(`${base}/exceptions/:comedianId/remove`, ...owner, async (req: AuthedRequest, res: Response) => {
    const venueId = await ownVenue(req, res);
    if (!venueId) return;
    await revokeException(res, db, venueId, String(req.params.comedianId), req.userId as string);
  });

  // Only ever about the caller. Bills of another account are never described.
  app.get('/api/me/dues-status', requireUser, requireRole('comedian'), limits.byMethod, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const venueId = req.query.venue_id;
    if (typeof venueId !== 'string' || !UUID_RE.test(venueId)) return refuse(res, 400, 'bad_request');
    const { data, error } = await db.rpc('billing_dues_status', { p_venue_id: venueId, p_comedian_id: req.userId });
    if (error) return fail500(res, 'status', error);
    res.status(200).json(data as ComedianDuesStatus);
  });
}
