import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendDbError } from './httpErrors.js';

// The first-time step of a new Google account (migration 045): account type, name, phone and, for a
// venue, its name. The rules live in SQL. requireUser refuses every other route until this is done.

export const ONBOARDING_PATH = '/api/me/onboarding';

const ERRORS: Record<string, [number, string]> = {
  not_found: [404, 'Account not found'],
  already_done: [409, 'Your account is already set up'],
  bad_role: [400, 'Choose comedian or venue'],
  bad_name: [400, 'Your name must be 2 to 100 characters'],
  bad_phone: [400, 'Enter a phone number of 10 to 15 digits'],
  bad_venue_name: [400, 'The venue name must be 2 to 100 characters'],
};

const text = (v: unknown) => (typeof v === 'string' ? v : '');

export function registerOnboardingRoute(app: Express, deps: { requireUser: RequestHandler; supabaseAdmin: SupabaseClient }): void {
  app.post(ONBOARDING_PATH, deps.requireUser, async (req: Request & { userId?: string }, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { data, error } = await deps.supabaseAdmin.rpc('complete_onboarding', {
      p_user_id: req.userId,
      p_role: text(body.role),
      p_name: text(body.name),
      // People type spaces, dashes and brackets; the stored form is digits with an optional +.
      p_phone: text(body.phone).replace(/[\s().-]/g, ''),
      p_venue_name: text(body.venue_name),
    });
    if (error) return sendDbError(res, error);
    const result = data as { success?: boolean; code?: string } | null;
    if (result?.success === true) return void res.status(200).json({ success: true });
    const [status, message] = ERRORS[result?.code ?? ''] ?? [500, 'Your account could not be set up. Please try again.'];
    res.status(status).json({ error: message, code: result?.code });
  });
}
