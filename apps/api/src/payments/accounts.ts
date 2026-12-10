import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';
import type { AccountBlockers, AdminAccount, AdminAccountMatch, AdminAccountSearch } from '@repo/types';

// Admin account routes (Step 10). Authorisation is the `/api/admin` default-deny guard in index.ts,
// so these MUST be registered after it; the SQL functions in migration 037 check the admin role
// again. Deactivation is two things: the database flag (which requireUser checks on every request)
// and a ban on sign-in. The flag is set first; if the ban fails the answer says so and the same
// request can be sent again.

interface AccountDeps {
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// About 100 years: Supabase has no "forever".
const BAN_FOREVER = '876000h';
const MAX_RESULTS = 10;
const CONFLICT = new Set(['blocked', 'is_admin', 'not_deactivated', 'already_unlinked', 'not_unlinked']);

function refuse(res: Response, status: number, code: string, extra: Record<string, unknown> = {}) {
  res.status(status).json({ error: code, code, ...extra });
}

function fail500(res: Response, where: string, error: { message?: string } | null) {
  console.error(`[admin-accounts] ${where}:`, error?.message);
  refuse(res, 500, 'account_request_failed');
}

const isReason = (v: unknown): v is string => typeof v === 'string' && v.length <= 2000;

export function registerAdminAccountRoutes(app: Express, deps: AccountDeps): void {
  const { supabaseAdmin } = deps;
  const limit = deps.limits.byMethod;
  const base = '/api/admin/accounts';

  type Result = { success?: boolean; code?: string } & Record<string, unknown>;

  /** The function's result, or null after answering 500. */
  async function call(res: Response, fn: string, args: Record<string, unknown>): Promise<Result | null> {
    const { data, error } = await supabaseAdmin.rpc(fn, args);
    if (error) {
      fail500(res, fn, error);
      return null;
    }
    return (data ?? {}) as Result;
  }

  function refuseResult(res: Response, result: Result) {
    const { success: _success, code = 'account_request_failed', ...rest } = result;
    const status = code === 'not_found' ? 404 : CONFLICT.has(code) ? 409 : 400;
    refuse(res, status, code, rest);
  }

  async function isBanned(userId: string): Promise<boolean | null> {
    const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId);
    if (error || !data.user) return null;
    const until = (data.user as { banned_until?: string | null }).banned_until;
    return !!until && new Date(until).getTime() > Date.now();
  }

  async function setBan(userId: string, banned: boolean): Promise<boolean> {
    const { error } = await supabaseAdmin.auth.admin.updateUserById(userId, { ban_duration: banned ? BAN_FOREVER : 'none' });
    if (error) console.error(`[admin-accounts] ${banned ? 'ban' : 'unban'}:`, error.message);
    return !error;
  }

  // Search as you type: any part of a name, an email or a venue name. A POST for the same reason
  // as the lookup below. A venue match lists its owner; the venue's address is never selected.
  app.post(`${base}/search`, deps.limits.reads, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const raw = (req.body ?? {}).q;
    if (typeof raw !== 'string' || raw.length > 100) return refuse(res, 400, 'bad_value');
    // "*" is a wildcard to the API layer and cannot be escaped, so it is dropped.
    const q = raw.replace(/\*/g, '').trim();
    if (q.length < 2) return refuse(res, 400, 'bad_value');
    const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const columns = 'id, name, email, role, is_active';
    // One more than shown from each, to know whether anything was left out.
    const [byName, byEmail, byVenue] = await Promise.all([
      supabaseAdmin.from('users').select(columns).ilike('name', pattern).order('name').limit(MAX_RESULTS + 1),
      supabaseAdmin.from('users').select(columns).ilike('email', pattern).order('name').limit(MAX_RESULTS + 1),
      supabaseAdmin.from('venues').select('owner_id').ilike('name', pattern).not('owner_id', 'is', null).order('name').limit(MAX_RESULTS + 1),
    ]);
    const firstError = byName.error ?? byEmail.error ?? byVenue.error;
    if (firstError) return fail500(res, 'search', firstError);

    const ownerIds = [...new Set((byVenue.data ?? []).map((v) => v.owner_id as string))];
    const owners = ownerIds.length
      ? await supabaseAdmin.from('users').select(columns).in('id', ownerIds)
      : { data: [], error: null };
    if (owners.error) return fail500(res, 'search owners', owners.error);

    const unique = new Map(
      [...(owners.data ?? []), ...(byName.data ?? []), ...(byEmail.data ?? [])].map((u) => [u.id as string, u]),
    );
    const users = [...unique.values()];
    const shown = users.slice(0, MAX_RESULTS);
    const venues = shown.length
      ? await supabaseAdmin.from('venues').select('owner_id, name').in('owner_id', shown.map((u) => u.id as string)).order('name')
      : { data: [], error: null };
    if (venues.error) return fail500(res, 'search venues', venues.error);

    const body: AdminAccountSearch = {
      results: shown.map((u) => ({
        id: u.id as string,
        name: u.name as string,
        email: u.email as string,
        role: u.role as AdminAccountMatch['role'],
        is_active: u.is_active as boolean,
        venue_names: (venues.data ?? []).filter((v) => v.owner_id === u.id).map((v) => v.name as string),
      })),
      more: users.length > MAX_RESULTS,
    };
    res.status(200).json(body);
  });

  // A POST so that email addresses stay out of URL logs.
  app.post(`${base}/lookup`, limit, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const raw = (req.body ?? {}).email;
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 320) return refuse(res, 400, 'bad_value');
    const email = raw.trim();
    // Exact address, any letter case. The query escapes the LIKE characters, and the result is
    // compared again because the API layer also reads "*" as a wildcard.
    const found = await supabaseAdmin
      .from('users')
      .select('id, name, email, role, is_active, email_normalized')
      .ilike('email', email.replace(/[\\%_]/g, '\\$&'))
      .limit(10);
    if (found.error) return fail500(res, 'lookup', found.error);
    const exact = (found.data ?? []).filter((u) => String(u.email).toLowerCase() === email.toLowerCase());
    const user = exact.find((u) => u.email === email) ?? (exact.length === 1 ? exact[0] : undefined);
    if (!user) return refuse(res, 404, 'not_found');

    const [blockers, matching, override, banned] = await Promise.all([
      supabaseAdmin.rpc('account_deactivation_blockers', { p_user_id: user.id }),
      supabaseAdmin
        .from('users')
        .select('id', { count: 'exact', head: true })
        .eq('email_normalized', user.email_normalized)
        .neq('id', user.id),
      supabaseAdmin.from('dues_identity_overrides').select('user_id').eq('user_id', user.id).maybeSingle(),
      isBanned(user.id as string),
    ]);
    const error = blockers.error ?? matching.error ?? override.error;
    if (error) return fail500(res, 'lookup details', error);

    const body: AdminAccount = {
      id: user.id as string,
      name: user.name as string,
      email: user.email as string,
      role: user.role as AdminAccount['role'],
      is_active: user.is_active as boolean,
      sign_in_banned: banned,
      matching_accounts: matching.count ?? 0,
      email_unlinked: !!override.data,
      blockers: blockers.data as AccountBlockers,
    };
    res.status(200).json(body);
  });

  app.post(`${base}/:id/deactivate`, limit, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) return refuse(res, 404, 'not_found');
    const { reason, confirm } = (req.body ?? {}) as Record<string, unknown>;
    if (!isReason(reason)) return refuse(res, 400, 'invalid_reason');
    if (typeof confirm !== 'string' || confirm.length > 20 || confirm.trim().toLowerCase() !== 'deactivate') {
      return refuse(res, 400, 'confirmation_required');
    }
    const result = await call(res, 'admin_deactivate_account', {
      p_user_id: id,
      p_admin_id: req.userId,
      p_reason: reason,
      p_confirm: 'deactivate',
    });
    if (!result) return;
    if (result.success !== true) return refuseResult(res, result);
    const { success: _success, ...rest } = result;
    res.status(200).json({ ...rest, sign_in_banned: await setBan(id, true) });
  });

  app.post(`${base}/:id/reactivate`, limit, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) return refuse(res, 404, 'not_found');
    const { reason } = (req.body ?? {}) as Record<string, unknown>;
    if (!isReason(reason)) return refuse(res, 400, 'invalid_reason');
    const result = await call(res, 'admin_reactivate_account', { p_user_id: id, p_admin_id: req.userId, p_reason: reason });
    if (!result) return;
    // Already active but still banned means an earlier unban failed: finish it.
    const unfinished = result.code === 'not_deactivated' && (await isBanned(id)) === true;
    if (result.success !== true && !unfinished) return refuseResult(res, result);
    if (!(await setBan(id, false))) return refuse(res, 502, 'unban_failed');
    res.status(200).json({ sign_in_banned: false });
  });

  async function setUnlinked(req: AuthedRequest, res: Response, userId: unknown, unlinked: boolean) {
    res.set('Cache-Control', 'no-store');
    if (typeof userId !== 'string' || !UUID_RE.test(userId)) return refuse(res, 404, 'not_found');
    const { reason } = (req.body ?? {}) as Record<string, unknown>;
    if (!isReason(reason)) return refuse(res, 400, 'invalid_reason');
    const result = await call(res, 'admin_set_email_unlink', {
      p_user_id: userId,
      p_admin_id: req.userId,
      p_reason: reason,
      p_unlinked: unlinked,
    });
    if (!result) return;
    if (result.success !== true) return refuseResult(res, result);
    res.status(200).json({ email_unlinked: unlinked });
  }

  app.post('/api/admin/dues-overrides', limit, (req: AuthedRequest, res: Response) =>
    setUnlinked(req, res, (req.body ?? {}).user_id, true),
  );
  app.delete('/api/admin/dues-overrides/:userId', limit, (req: AuthedRequest, res: Response) =>
    setUnlinked(req, res, req.params.userId, false),
  );
}
