import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { reservedLimit } from './payments/rateLimits.js';

// Reserved comedians (migration 039). The rules live in SQL; these routes pass the signed-in user
// as the actor. Addresses travel in request bodies only, never in a URL, and are not logged.

interface ReservedDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'comedian' | 'venue_producer') => RequestHandler;
  supabaseAdmin: SupabaseClient;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_MAX = 254;
const KEEP_MAX = 1000;
const ADD_MAX = 100;

const ERRORS: Record<string, [number, string]> = {
  not_found: [404, 'Not found'],
  not_approved: [403, 'Your venue needs to be approved before you can add comedians'],
  no_match: [400, 'No comedian account uses that email address'],
  bad_value: [400, 'That list could not be saved. Refresh and try again.'],
};

export interface ReservedChange {
  allowAll: boolean | null;
  keep: string[] | null;
  add: string[] | null;
}

const isEmail = (v: unknown): v is string => typeof v === 'string' && v.length <= EMAIL_MAX && v.includes('@');

/**
 * `{ allow_all?, keep?, add? }`. keep (comedian ids already on the list) and add (typed addresses)
 * come together or not at all: one without the other would silently empty the list.
 */
export function parseReservedChange(body: unknown): { change: ReservedChange } | { error: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { error: 'Invalid list' };
  const { allow_all: allowAll, keep, add } = body as Record<string, unknown>;

  if (allowAll !== undefined && typeof allowAll !== 'boolean') return { error: 'allow_all must be true or false' };
  if ((keep === undefined) !== (add === undefined)) return { error: 'keep and add must be sent together' };
  if (keep !== undefined) {
    if (!Array.isArray(keep) || keep.length > KEEP_MAX || !keep.every((v) => typeof v === 'string' && UUID_RE.test(v))) {
      return { error: 'keep must be a list of comedian ids' };
    }
    if (!Array.isArray(add) || add.length > ADD_MAX || !add.every(isEmail)) {
      return { error: 'add must be a list of email addresses' };
    }
  }
  if (allowAll === undefined && keep === undefined) return { error: 'Nothing to change' };

  return {
    change: {
      allowAll: (allowAll as boolean | undefined) ?? null,
      keep: (keep as string[] | undefined) ?? null,
      add: (add as string[] | undefined) ?? null,
    },
  };
}

/** Turns a SQL `{success:false, code}` into an HTTP error. Returns true if it answered. */
export function answerReservedFailure(res: Response, result: unknown): boolean {
  const r = result as { success?: boolean; code?: string; email?: string } | null;
  if (r?.success === true) return false;
  const known = r?.code ? ERRORS[r.code] : undefined;
  if (!known) {
    res.status(500).json({ error: 'The list could not be saved' });
    return true;
  }
  res.status(known[0]).json({ error: known[1], code: r?.code, ...(r?.email ? { email: r.email } : {}) });
  return true;
}

export function registerReservedRoutes(app: Express, deps: ReservedDeps): void {
  const { requireUser, requireRole, supabaseAdmin } = deps;
  const owner = [requireUser, requireRole('venue_producer')];

  const fail = (res: Response, where: string, message?: string) => {
    console.error(`[reserved] ${where}:`, message);
    res.status(500).json({ error: 'The request could not be completed' });
  };

  /** The signed-in owner's venue id, or null after answering. */
  async function ownVenue(req: AuthedRequest, res: Response): Promise<string | null> {
    const { data, error } = await supabaseAdmin
      .from('venues')
      .select('id')
      .eq('owner_id', req.userId as string)
      .order('id')
      .limit(1)
      .maybeSingle();
    if (error) fail(res, 'venue', error.message);
    else if (!data) res.status(404).json({ error: 'No venue found for this account' });
    return (data?.id as string | undefined) ?? null;
  }

  /** Runs a list function and sends its result without the `success` flag. */
  async function send(res: Response, name: string, args: Record<string, unknown>): Promise<void> {
    const { data, error } = await supabaseAdmin.rpc(name, args);
    if (error) return fail(res, name, error.message);
    if (answerReservedFailure(res, data)) return;
    const { success: _success, ...rest } = data as Record<string, unknown>;
    res.status(200).json(rest);
  }

  app.post('/api/owner/reserved/search', ...owner, reservedLimit, async (req: AuthedRequest, res: Response) => {
    const email = (req.body as { email?: unknown } | undefined)?.email;
    if (!isEmail(email)) {
      res.status(400).json({ error: 'Enter a full email address' });
      return;
    }
    const venueId = await ownVenue(req, res);
    if (!venueId) return;
    await send(res, 'reserved_search', { p_venue_id: venueId, p_actor_id: req.userId, p_email: email });
  });

  app.get('/api/owner/reserved', ...owner, async (req: AuthedRequest, res: Response) => {
    const venueId = await ownVenue(req, res);
    if (!venueId) return;
    await send(res, 'reserved_get_venue', { p_venue_id: venueId, p_actor_id: req.userId });
  });

  app.put('/api/owner/reserved', ...owner, reservedLimit, async (req: AuthedRequest, res: Response) => {
    const parsed = parseReservedChange(req.body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const venueId = await ownVenue(req, res);
    if (!venueId) return;
    const { allowAll, keep, add } = parsed.change;
    await send(res, 'reserved_save_venue', {
      p_venue_id: venueId, p_actor_id: req.userId, p_allow_all: allowAll, p_keep: keep, p_add: add,
    });
  });

  app.get('/api/owner/reserved/shows/:id', ...owner, async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    await send(res, 'reserved_get_show', { p_show_id: id, p_actor_id: req.userId });
  });

  app.put('/api/owner/reserved/shows/:id', ...owner, reservedLimit, async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const parsed = parseReservedChange(req.body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const { allowAll, keep, add } = parsed.change;
    await send(res, 'reserved_save_show', {
      p_show_id: id, p_actor_id: req.userId, p_allow_all: allowAll, p_keep: keep, p_add: add,
    });
  });

  // Which of a venue's spots the signed-in comedian cannot apply for. No list is ever revealed.
  app.get('/api/me/reserved/venues/:id', requireUser, requireRole('comedian'), async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Venue not found' });
      return;
    }
    const { data, error } = await supabaseAdmin.rpc('reserved_blocked_spots', { p_venue_id: id, p_comedian_id: req.userId });
    if (error) return fail(res, 'reserved_blocked_spots', error.message);
    res.status(200).json({ blocked_spot_ids: data ?? [] });
  });
}
