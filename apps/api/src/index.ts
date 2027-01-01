import "dotenv/config";
import { networkInterfaces } from 'node:os';
import cors from 'cors';
import express from 'express';

import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import type { NextFunction, Request, Response } from 'express';
import { deriveDisplayStatus } from '@repo/types';
import { validatePhotoUrls } from '@repo/types/photoHosts.js';
import type { AdminVenueDetail, AdminVenueListResponse, VenueDisplayStatus } from '@repo/types';
import { supabase, supabaseAdmin } from './lib/supabase.js';
import { runBillingStartupCheck } from './billing/startup.js';
import { registerOwnerBillingRoutes } from './payments/owner.js';
import { registerOwnerDecisionRoutes } from './payments/decisions.js';
import { registerComedianBillingRoutes } from './payments/me.js';
import { registerPaymentSubmissionRoutes } from './payments/upload.js';
import { registerBillReviewRoutes } from './payments/review.js';
import { registerAdminBillingRoutes } from './payments/admin.js';
import { registerDuesRoutes } from './payments/dues.js';
import { registerAdminAccountRoutes } from './payments/accounts.js';
import { answerReservedFailure, parseReservedChange, registerReservedRoutes, type ReservedChange } from './reserved.js';
import { createProofStorage } from './payments/proofStorage.js';
import { addressLimit, createBillingLimits, memberLimit } from './payments/rateLimits.js';
import { handleError, sendDbError, unknownRoute } from './httpErrors.js';
import { ONBOARDING_PATH, registerOnboardingRoute } from './onboarding.js';
import { registerAdminPaymentQrRoutes, registerPaymentQrRoutes } from './payments/qr.js';
import { registerVenuePhotoRoutes, removeDroppedPhotos } from './venuePhotos.js';

interface AuthedRequest extends Request {
  userId?: string;
  /** Read by requireUser along with the active flag; null when there is no users row. */
  userRole?: string | null;
}

async function requireUser(req: AuthedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : undefined;

  if (!token) {
    res.status(401).json({ error: 'Missing authorization token' });
    return;
  }

  const { data, error } = await supabase.auth.getUser(token);

  const deactivated = { error: 'This account has been deactivated. Contact support.', code: 'account_deactivated' };

  if (error || !data.user) {
    if (error?.code === 'user_banned') {
      res.status(403).json(deactivated);
      return;
    }
    // Not being able to ask is not a refusal: a 401 would log the user out.
    if (error && (isAuthRetryableFetchError(error) || (error.status ?? 0) >= 500 || error.status === 429)) {
      res.status(503).json({ error: 'Could not check your session. Please try again.' });
      return;
    }
    res.status(401).json({ error: 'Invalid or expired session' });
    return;
  }

  // A deactivated account is refused even while its token is still valid. If the
  // flag cannot be read, the request is refused too.
  // The role comes along, so requireRole needs no read of its own.
  const account = await supabaseAdmin.from('users').select('is_active, role, onboarded_at').eq('id', data.user.id).maybeSingle();
  if (account.error) {
    console.error('[auth] account check:', account.error.message);
    res.status(500).json({ error: 'Could not check your account' });
    return;
  }
  if (account.data && account.data.is_active === false) {
    res.status(403).json(deactivated);
    return;
  }

  // A new Google account chooses its type first; until then it may do nothing else.
  if (account.data && account.data.onboarded_at === null && req.path !== ONBOARDING_PATH) {
    res.status(403).json({ error: 'Finish setting up your account first.', code: 'onboarding_required' });
    return;
  }

  req.userId = data.user.id;
  req.userRole = (account.data?.role as string | undefined) ?? null;
  await memberLimit(req, res, next);
}

function requireRole(role: 'comedian' | 'venue_producer' | 'admin') {
  // Always runs after requireUser, which read the role from the database for this request.
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (req.userRole !== role) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    next();
  };
}

const PROFILE_EDITABLE_FIELDS = [
  'phone',
  'bio',
  'contact_email',
  'youtube_url',
  'x_url',
  'instagram_url',
  'maps_url',
] as const;

type ProfileEditableField = (typeof PROFILE_EDITABLE_FIELDS)[number];

const VENUE_EDITABLE_FIELDS = [
  'instagram_url',
  'x_url',
  'maps_url',
  'contact_email',
  'contact_phone',
] as const;

type VenueEditableField = (typeof VENUE_EDITABLE_FIELDS)[number];

// Name, city and description are the venue's identity. The owner can change
// them only while the venue is waiting on, or being asked for changes by, the
// admin ("fix and resubmit"); once approved (or rejected/suspended) they are
// admin-only. Address is deliberately not editable anywhere yet.
const VENUE_DETAIL_FIELDS = ['name', 'city', 'description'] as const;
const OWNER_DETAIL_EDITABLE_STATUSES = ['pending', 'changes_requested'];
const VENUE_NAME_MIN = 2;
const VENUE_NAME_MAX = 100;
const VENUE_DESCRIPTION_MAX = 1000;
// The cities the owner and admin forms offer (the API is the single source;
// clients read it from GET /api/venues/mine/status). A venue's existing city
// is always accepted unchanged so venues outside this list are not locked out.
const VENUE_CITIES = ['Delhi', 'Mumbai', 'Bangalore', 'Pune'];

const FORBIDDEN_PROFILE_FIELDS = [
  'name',
  'full_name',
  'email',
  'role',
  'id',
  'is_active',
  'profile_picture',
  'city',
  'username',
  'password',
  'password_hash',
  'created_at',
  'updated_at',
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const app = express();
app.disable('x-powered-by');
// On Vercel the last X-Forwarded-For entry is written by the platform; elsewhere it is not trusted.
app.set('trust proxy', process.env.VERCEL ? 1 : false);
const PORT = Number(process.env.PORT) || 8080;
const allowedOrigins = [
  'http://localhost:3000',
  process.env.CORS_ORIGIN ?? '',
].filter(Boolean);

// Testing on a phone over the LAN: the page comes from this machine's network address, and the web
// dev server forwards that Origin to the API. Allowed outside production only, and only for this
// machine's own current addresses (they change with DHCP, so they are read on each request).
function isOwnLanOrigin(origin: string): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  return Object.values(networkInterfaces())
    .flat()
    .some((a) => a !== undefined && a.family === 'IPv4' && !a.internal && origin === `http://${a.address}:3000`);
}

app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    // Answers can be personal, and the host's CDN must never keep one.
    'Cache-Control': 'no-store',
  });
  next();
});
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin) || isOwnLanOrigin(origin)) {
        callback(null, true);
      } else {
        callback(Object.assign(new Error('Not allowed by CORS'), { status: 403 }));
      }
    },
    credentials: true,
  })
);
app.use(addressLimit);
app.use(express.json());

// Every :id in this API is a UUID, so anything else cannot exist.
app.param('id', (_req, res, next, id) => {
  if (UUID_RE.test(id)) next();
  else res.status(404).json({ error: 'Not found', code: 'not_found' });
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

// The one place that defines "a venue the public may see": approved, active,
// not hidden and not suspended (mirrors venue_is_public in migration 018).
// Pass a column prefix for an embedded relation, e.g. 'venues.'. Every public
// read path uses this rather than its own list of conditions.
const PUBLIC_VENUE_CONDITIONS: ReadonlyArray<readonly [string, boolean]> = [
  ['admin_approved', true],
  ['is_active', true],
  ['is_hidden', false],
  ['is_suspended', false],
];

function publicVenueFilters<Q>(query: Q, prefix = ''): Q {
  // The Supabase builder's own generics are too deep to constrain here; the
  // type is passed through unchanged so callers keep chaining normally.
  return PUBLIC_VENUE_CONDITIONS.reduce(
    (q, [column, value]) => (q as unknown as { eq: (c: string, v: boolean) => Q }).eq(`${prefix}${column}`, value),
    query
  );
}

app.get('/api/venues', async (req: Request, res: Response) => {
  const city = typeof req.query.city === 'string' ? req.query.city : undefined;

  let query = publicVenueFilters(
    supabase.from('venues').select('id, name, address, city, photos, description')
  );

  if (city) {
    query = query.ilike('city', city);
  }

  const { data, error } = await query;

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data ?? []);
});

app.get('/api/shows', async (req: Request, res: Response) => {
  const city = typeof req.query.city === 'string' ? req.query.city : undefined;
  const date = typeof req.query.date === 'string' ? req.query.date : undefined;
  const spot_type = typeof req.query.spot_type === 'string' ? req.query.spot_type : undefined;
  const after_time =
    typeof req.query.after_time === 'string' ? req.query.after_time : undefined;
  const before_time =
    typeof req.query.before_time === 'string' ? req.query.before_time : undefined;
  const venue_name =
    typeof req.query.venue_name === 'string' ? req.query.venue_name : undefined;

  if (spot_type && spot_type !== 'busking' && spot_type !== 'non_busking') {
    res.status(400).json({
      error: 'spot_type must be busking or non_busking',
    });
    return;
  }

  if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)))) {
    res.status(400).json({ error: 'date must be a YYYY-MM-DD date' });
    return;
  }
  if ([after_time, before_time].some((t) => t && !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(t))) {
    res.status(400).json({ error: 'after_time and before_time must be HH:MM times' });
    return;
  }

  let query = publicVenueFilters(
    supabase
      .from('shows')
      .select(
        'id, venue_id, date, start_time, end_time, spot_type, total_spots, available_spots, charge, venues!inner(id, name, city, admin_approved, is_active, is_hidden, is_suspended)'
      )
      .eq('is_cancelled', false),
    'venues.'
  )
    .order('date', { ascending: true })
    .order('start_time', { ascending: true });

  if (date) {
    query = query.eq('date', date);
  }
  if (spot_type) {
    query = query.eq('spot_type', spot_type);
  }
  if (after_time) {
    query = query.gte('start_time', after_time);
  }
  if (before_time) {
    query = query.lte('start_time', before_time);
  }
  if (city) {
    query = query.ilike('venues.city', city);
  }
  if (venue_name) {
    query = query.ilike('venues.name', `%${venue_name}%`);
  }

  const { data, error } = await query;

  if (error) {
    sendDbError(res, error);
    return;
  }

  const results = (data ?? []).map((show: {
    id: string;
    venue_id: string;
    date: string;
    start_time: string;
    end_time: string;
    spot_type: 'busking' | 'non_busking';
    total_spots: number;
    available_spots: number;
    charge: number;
  }) => ({
    id: show.id,
    venue_id: show.venue_id,
    date: show.date,
    start_time: show.start_time,
    end_time: show.end_time,
    spot_type: show.spot_type,
    total_spots: show.total_spots,
    available_spots: show.available_spots,
    charge: show.charge,
  }));

  res.status(200).json(results);
});


app.get('/api/venues/:id', async (req: Request, res: Response) => {
  const id = req.params.id;

  // Hidden and suspended venues 404 here too: this route used to ignore both,
  // so a hidden venue's detail and spots were reachable by id.
  const { data: venueRow, error: venueError } = await publicVenueFilters(
    supabase
      .from('venues')
      .select('id, name, address, city, photos, description, instagram_url, x_url, maps_url, cancel_cutoff_hours, owner_id')
      .eq('id', id)
  ).maybeSingle();

  if (venueError) {
    sendDbError(res, venueError);
    return;
  }

  if (!venueRow) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  const { owner_id, ...venue } = venueRow;

  const { data: shows, error: showsError } = await supabase
    .from('shows')
    .select('id, venue_id, date, start_time, end_time, spot_type, total_spots, available_spots, charge')
    .eq('venue_id', id)
    .eq('is_cancelled', false)
    .order('date', { ascending: true })
    .order('start_time', { ascending: true });

  if (showsError) {
    sendDbError(res, showsError);
    return;
  }

  let spots: unknown[] = [];
  if (owner_id) {
    const today = new Date().toISOString().slice(0, 10);
    const { data: spotsData, error: spotsError } = await supabaseAdmin
      .from('spots')
      .select(SPOT_SELECT)
      .eq('venue_producer_id', owner_id)
      .eq('is_cancelled', false)
      .gte('date', today)
      .order('date', { ascending: true })
      .order('start_time', { ascending: true });

    if (spotsError) {
      sendDbError(res, spotsError);
      return;
    }
    spots = spotsData ?? [];
  }

  res.status(200).json({ venue, shows: shows ?? [], spots });
});

// A venue's contact details are for signed-in accounts only (migration 041).
app.get('/api/venues/:id/contact', requireUser, async (req: Request, res: Response) => {
  const { data, error } = await publicVenueFilters(
    supabaseAdmin.from('venues').select('contact_email, contact_phone').eq('id', req.params.id)
  ).maybeSingle();

  if (error) {
    sendDbError(res, error);
    return;
  }
  if (!data) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }
  res.status(200).json(data);
});

// Shared by PATCH /api/venues/mine and PATCH /api/venues/:id — validates
// and applies VENUE_EDITABLE_FIELDS to a venue row already confirmed to
// belong to the requesting venue producer. See specs/venue-social-links.md
// (bug: venue-producer profile edits were writing instagram_url/maps_url/
// contact_email to the `users` table instead of `venues`, which is what
// /venues' Connect component actually reads).
type VenueFieldUpdates = Partial<
  Record<VenueEditableField | (typeof VENUE_DETAIL_FIELDS)[number], string | null>
> & { photos?: string[] };

// Length caps shared by the owner and admin paths.
const VENUE_LINK_MAX = 2048;
const VENUE_EMAIL_MAX = 254;
const VENUE_PHONE_MAX = 32;

// The one validator for venue fields, used by the owner PATCH and the admin
// PATCH so both follow the same rules. Only keys present in `body` are checked
// and returned. `photos` is honoured only when allowPhotos is set (admin); for
// the owner it is ignored, as before. `currentCity` is the venue's stored city
// (needed only when `city` is in the body), so an out-of-list city is accepted
// unchanged.
function validateVenueFields(
  body: Record<string, unknown>,
  opts: { currentCity?: string | null; allowPhotos?: boolean }
): { updates: VenueFieldUpdates; hasDetailFields: boolean } | { error: string } {
  const updates: VenueFieldUpdates = {};

  for (const field of VENUE_EDITABLE_FIELDS) {
    if (!(field in body)) {
      continue;
    }
    const raw = body[field];
    if (raw !== null && typeof raw !== 'string') {
      return { error: `${field} must be a string` };
    }
    const trimmed: string | null = typeof raw === 'string' ? raw.trim() : null;
    updates[field] = trimmed === '' ? null : trimmed;
  }

  let hasDetailFields = false;
  for (const field of VENUE_DETAIL_FIELDS) {
    if (!(field in body)) {
      continue;
    }
    hasDetailFields = true;
    const raw = body[field];
    if (typeof raw !== 'string') {
      return { error: `${field} must be a string` };
    }
    const trimmed = raw.trim();

    if (field === 'name' && (trimmed.length < VENUE_NAME_MIN || trimmed.length > VENUE_NAME_MAX)) {
      return { error: `Venue name must be ${VENUE_NAME_MIN}-${VENUE_NAME_MAX} characters` };
    }
    if (field === 'description' && trimmed.length > VENUE_DESCRIPTION_MAX) {
      return { error: `Description must be ${VENUE_DESCRIPTION_MAX} characters or fewer` };
    }
    if (field === 'city' && !VENUE_CITIES.includes(trimmed) && opts.currentCity !== trimmed) {
      return { error: `City must be one of: ${VENUE_CITIES.join(', ')}` };
    }

    updates[field] = trimmed;
  }

  if (opts.allowPhotos && 'photos' in body) {
    const result = validatePhotoUrls(body.photos);
    if (!result.ok) {
      return { error: result.error };
    }
    updates.photos = result.photos;
  }

  if (Object.keys(updates).length === 0) {
    return { error: 'No editable fields provided' };
  }

  if (updates.contact_email) {
    if (updates.contact_email.length > VENUE_EMAIL_MAX) {
      return { error: `Contact email must be ${VENUE_EMAIL_MAX} characters or fewer` };
    }
    if (!/^[^@]+@[^@]+\.[^@]+$/.test(updates.contact_email)) {
      return { error: 'Invalid contact email format' };
    }
  }

  if (updates.contact_phone && updates.contact_phone.length > VENUE_PHONE_MAX) {
    return { error: `Contact phone must be ${VENUE_PHONE_MAX} characters or fewer` };
  }

  for (const urlField of ['instagram_url', 'x_url', 'maps_url'] as const) {
    const value = updates[urlField];
    if (value && !/^https?:\/\//i.test(value)) {
      return { error: `${urlField} must start with http:// or https://` };
    }
    if (value && value.length > VENUE_LINK_MAX) {
      return { error: `${urlField} must be ${VENUE_LINK_MAX} characters or fewer` };
    }
  }

  return { updates, hasDetailFields };
}

async function applyVenueEditableUpdates(res: Response, venueId: string, body: Record<string, unknown>) {
  let currentCity: string | null = null;
  if (typeof body.city === 'string' && !VENUE_CITIES.includes(body.city.trim())) {
    const { data: current } = await supabaseAdmin.from('venues').select('city').eq('id', venueId).maybeSingle();
    currentCity = current?.city ?? null;
  }

  const validated = validateVenueFields(body, { currentCity });
  if ('error' in validated) {
    res.status(400).json({ error: validated.error });
    return;
  }
  const { updates, hasDetailFields } = validated;

  let query = supabaseAdmin.from('venues').update(updates).eq('id', venueId);
  if (hasDetailFields) {
    // The status check rides on the UPDATE itself, so an admin approving the
    // venue at the same moment cannot be raced past.
    query = query.in('review_status', OWNER_DETAIL_EDITABLE_STATUSES);
  }

  const { data, error } = await query
    .select('id, name, address, city, photos, description, instagram_url, x_url, maps_url, contact_email, contact_phone')
    .maybeSingle();

  if (error) {
    sendDbError(res, error);
    return;
  }

  if (!data) {
    if (hasDetailFields) {
      res.status(409).json({
        error: 'Name, city and description can only be changed while the venue is pending or has changes requested',
      });
    } else {
      res.status(404).json({ error: 'Venue not found' });
    }
    return;
  }

  res.status(200).json(data);
}

const OWNER_VENUE_STATUS_SELECT =
  'id, name, city, description, review_status, review_reason, reviewed_at, submitted_at, admin_approved, is_active, is_suspended, suspension_reason, suspended_at, cancel_cutoff_hours';

// The owner's own venue state for their dashboard: where it stands in review,
// the admin's note, and what they may do next. Does not expose hide state.
app.get('/api/venues/mine/status', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const { data, error } = await supabaseAdmin
    .from('venues')
    .select(OWNER_VENUE_STATUS_SELECT)
    .eq('owner_id', req.userId as string)
    .maybeSingle();

  if (error) {
    sendDbError(res, error);
    return;
  }

  if (!data) {
    res.status(404).json({ error: 'No venue found for this account' });
    return;
  }

  const { admin_approved, is_active, ...venue } = data;
  res.status(200).json({
    ...venue,
    can_operate: admin_approved && is_active && !venue.is_suspended,
    can_edit_details: OWNER_DETAIL_EDITABLE_STATUSES.includes(venue.review_status),
    allowed_cities: VENUE_CITIES,
  });
});

// changes_requested -> pending (back into the admin's queue).
app.post('/api/venues/mine/resubmit', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const { data, error } = await supabaseAdmin.rpc('owner_resubmit_venue', {
    p_owner_id: req.userId,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  if (!data?.success) {
    const message = typeof data?.error === 'string' ? data.error : 'Could not resubmit';
    res.status(/no venue found/i.test(message) ? 404 : 409).json({ error: message });
    return;
  }

  res.status(200).json({ success: true });
});

// Cancellation window (migration 029): how many whole hours before a show
// starts a comedian may still cancel an ACCEPTED spot. Chosen by the owner,
// 0 to 12 (12 is the default and the maximum). The value is copied onto each
// request when it is accepted, so changing it never affects a spot that is
// already accepted. Allowed in every venue state. The database CHECK is the
// backstop; this validates first so the owner gets a clear message. Must stay
// registered before /api/venues/:id for the same reason as the routes around it.
const CANCEL_CUTOFF_MIN_HOURS = 0;
const CANCEL_CUTOFF_MAX_HOURS = 12;

app.patch('/api/venues/mine/cancel-cutoff', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const value = ((req.body ?? {}) as Record<string, unknown>).cancel_cutoff_hours;

  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < CANCEL_CUTOFF_MIN_HOURS ||
    value > CANCEL_CUTOFF_MAX_HOURS
  ) {
    res.status(400).json({
      error: `cancel_cutoff_hours must be a whole number from ${CANCEL_CUTOFF_MIN_HOURS} to ${CANCEL_CUTOFF_MAX_HOURS}`,
    });
    return;
  }

  const { data: venueRow, error: venueError } = await supabaseAdmin
    .from('venues')
    .select('id')
    .eq('owner_id', userId)
    .maybeSingle();

  if (venueError) {
    sendDbError(res, venueError);
    return;
  }

  if (!venueRow) {
    res.status(404).json({ error: 'No venue found for this account' });
    return;
  }

  const { data, error } = await supabaseAdmin
    .from('venues')
    .update({ cancel_cutoff_hours: value })
    .eq('id', venueRow.id)
    .select('cancel_cutoff_hours')
    .maybeSingle();

  if (error) {
    sendDbError(res, error);
    return;
  }

  if (!data) {
    res.status(404).json({ error: 'No venue found for this account' });
    return;
  }

  res.status(200).json({ success: true, cancel_cutoff_hours: data.cancel_cutoff_hours });
});

// Lets a venue producer update their own venue's social/contact links
// without already knowing their venue's id (the profile-edit form only
// has the logged-in user's id). Must be registered before /api/venues/:id
// so Express doesn't match "mine" as an :id param.
app.patch('/api/venues/mine', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const body = (req.body ?? {}) as Record<string, unknown>;

  const { data: venueRow, error: venueError } = await supabaseAdmin
    .from('venues')
    .select('id')
    .eq('owner_id', userId)
    .maybeSingle();

  if (venueError) {
    sendDbError(res, venueError);
    return;
  }

  if (!venueRow) {
    res.status(404).json({ error: 'No venue found for this account' });
    return;
  }

  await applyVenueEditableUpdates(res, venueRow.id, body);
});

app.patch('/api/venues/:id', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;
  const body = (req.body ?? {}) as Record<string, unknown>;

  const { data: venueRow, error: venueError } = await supabaseAdmin
    .from('venues')
    .select('owner_id')
    .eq('id', id)
    .maybeSingle();

  if (venueError) {
    sendDbError(res, venueError);
    return;
  }

  if (!venueRow || venueRow.owner_id !== userId) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  await applyVenueEditableUpdates(res, String(id), body);
});

// Default-deny: every route registered under /api/admin after this line needs
// a valid session AND the admin role, even if its own definition forgets the
// per-route middleware. Keep new admin routes below this line.
app.use('/api/admin', requireUser, requireRole('admin'));

// Lets the /admin pages ask the server (not localStorage) whether the current
// session is an admin. Non-admins get 403 from the prefix guard above.
app.get('/api/admin/me', async (req: AuthedRequest, res: Response) => {
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('id, name')
    .eq('id', req.userId as string)
    .single();

  if (error || !data) {
    res.status(500).json({ error: 'Failed to load admin profile' });
    return;
  }

  res.status(200).json({ id: data.id, name: data.name, role: 'admin' });
});

// Every venue in every state, for /admin/venues. Deliberately omits address
// (out of scope, see specs/admin-venue-management.md). Oldest submission
// first so the review queue reads in order.
//
// Optional filters: q (venue NAME only, case-insensitive substring, cut to
// ADMIN_VENUE_SEARCH_MAX), city (case-insensitive exact), status (one display
// status, see deriveDisplayStatus in @repo/types). Filtering happens here, in
// memory, because the display status is derived, not stored; that also means
// q is never a SQL pattern, so % and _ need no escaping. This loads every
// venue per request: fine at hundreds of rows, move it into SQL if it grows
// to many thousands. Response: { venues, counts, cities }. counts follow q and
// city but ignore status (so the tiles stay a breakdown of the search);
// cities is the full distinct list so the dropdown does not shift while typing.
const ADMIN_VENUE_SEARCH_MAX = 100;
const ADMIN_VENUE_STATUSES: VenueDisplayStatus[] = [
  'pending',
  'changes_requested',
  'approved',
  'hidden',
  'suspended',
  'rejected',
];

app.get('/api/admin/manage/venues', async (req: AuthedRequest, res: Response) => {
  const rawQ = typeof req.query.q === 'string' ? req.query.q : '';
  const rawCity = typeof req.query.city === 'string' ? req.query.city : '';
  const rawStatus = typeof req.query.status === 'string' ? req.query.status : '';

  const q = rawQ.trim().slice(0, ADMIN_VENUE_SEARCH_MAX).toLowerCase();
  const city = rawCity.trim().toLowerCase();

  if (rawStatus !== '' && !ADMIN_VENUE_STATUSES.includes(rawStatus as VenueDisplayStatus)) {
    res.status(400).json({ error: `status must be one of: ${ADMIN_VENUE_STATUSES.join(', ')}` });
    return;
  }
  const status = rawStatus as VenueDisplayStatus | '';

  const { data, error } = await supabaseAdmin
    .from('venues')
    .select(
      'id, name, city, owner_id, review_status, review_reason, reviewed_at, submitted_at, is_hidden, hidden_reason, is_suspended, suspension_reason, suspended_at, created_at, updated_at'
    )
    .order('submitted_at', { ascending: true });

  if (error) {
    sendDbError(res, error);
    return;
  }

  const allRows = data ?? [];

  const cities = Array.from(new Set(allRows.map((v) => v.city).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b)
  );

  const counts: AdminVenueListResponse['counts'] = {
    all: 0,
    pending: 0,
    changes_requested: 0,
    approved: 0,
    hidden: 0,
    suspended: 0,
    rejected: 0,
  };
  const rows = [];
  for (const v of allRows) {
    if (q !== '' && !String(v.name ?? '').toLowerCase().includes(q)) continue;
    if (city !== '' && String(v.city ?? '').trim().toLowerCase() !== city) continue;
    const displayStatus = deriveDisplayStatus(v);
    counts.all += 1;
    counts[displayStatus] += 1;
    if (status === '' || displayStatus === status) rows.push(v);
  }

  const ownerIds = Array.from(new Set(rows.map((v) => v.owner_id).filter(Boolean)));

  const owners: Record<string, { name: string; email: string }> = {};
  if (ownerIds.length > 0) {
    const { data: ownerRows, error: ownersError } = await supabaseAdmin
      .from('users')
      .select('id, name, email')
      .in('id', ownerIds);

    if (ownersError) {
      sendDbError(res, ownersError);
      return;
    }

    (ownerRows ?? []).forEach((o: { id: string; name: string; email: string }) => {
      owners[o.id] = { name: o.name, email: o.email };
    });
  }

  const body: AdminVenueListResponse = {
    venues: rows.map((v) => ({
      ...v,
      owner_name: owners[v.owner_id]?.name ?? null,
      owner_email: owners[v.owner_id]?.email ?? null,
    })),
    counts,
    cities,
  };
  res.status(200).json(body);
});

const REVIEW_REASON_MAX = 500;

// Runs one venue review RPC (migration 018) and maps its { success, error }
// result to HTTP: not found -> 404, wrong starting state -> 409. The RPC does
// the state check and the update in one statement, so two admins acting on
// the same venue cannot both win.
async function runVenueReviewAction(
  res: Response,
  rpcName:
    | 'admin_approve_venue'
    | 'admin_reject_venue'
    | 'admin_request_changes'
    | 'admin_reopen_venue'
    | 'admin_hide_venue'
    | 'admin_unhide_venue'
    | 'admin_suspend_venue'
    | 'admin_unsuspend_venue'
    | 'venue_suspension_preview'
    | 'admin_venue_stats',
  args: Record<string, unknown>
) {
  const { data, error } = await supabaseAdmin.rpc(rpcName, args);

  if (error) {
    sendDbError(res, error);
    return;
  }

  if (!data?.success) {
    const message = typeof data?.error === 'string' ? data.error : 'Action failed';
    res.status(/not found/i.test(message) ? 404 : 409).json({ error: message });
    return;
  }

  res.status(200).json(data);
}

// Required, non-blank, bounded reason (reject / request changes). The owner
// reads it verbatim on their dashboard.
function parseReviewReason(body: unknown): { reason: string } | { error: string } {
  const raw = (body as { reason?: unknown } | null)?.reason;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { error: 'A reason is required' };
  }
  const reason = raw.trim();
  if (reason.length > REVIEW_REASON_MAX) {
    return { error: `Reason must be ${REVIEW_REASON_MAX} characters or fewer` };
  }
  return { reason };
}

app.post('/api/admin/manage/venues/:id/approve', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  await runVenueReviewAction(res, 'admin_approve_venue', {
    p_venue_id: id,
    p_admin_id: req.userId,
  });
});

app.post('/api/admin/manage/venues/:id/reject', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  const parsed = parseReviewReason(req.body);
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  await runVenueReviewAction(res, 'admin_reject_venue', {
    p_venue_id: id,
    p_reason: parsed.reason,
    p_admin_id: req.userId,
  });
});

app.post('/api/admin/manage/venues/:id/request-changes', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  const parsed = parseReviewReason(req.body);
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  await runVenueReviewAction(res, 'admin_request_changes', {
    p_venue_id: id,
    p_reason: parsed.reason,
    p_admin_id: req.userId,
  });
});

// Suspension (migration 021). Suspending cancels every upcoming show and its
// pending / accepted / waitlisted requests in the same transaction; unsuspending
// restores nothing. The preview uses the same "upcoming" predicate as the
// suspend, so the counts an admin confirms are the counts acted on (give or
// take anything that changes between the two calls; the suspend response
// carries the real numbers).
app.get('/api/admin/manage/venues/:id/suspension-preview', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  await runVenueReviewAction(res, 'venue_suspension_preview', { p_venue_id: id });
});

app.post('/api/admin/manage/venues/:id/suspend', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  const parsed = parseReviewReason(req.body);
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  await runVenueReviewAction(res, 'admin_suspend_venue', {
    p_venue_id: id,
    p_reason: parsed.reason,
    p_admin_id: req.userId,
  });
});

app.post('/api/admin/manage/venues/:id/unsuspend', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  await runVenueReviewAction(res, 'admin_unsuspend_venue', {
    p_venue_id: id,
    p_admin_id: req.userId,
  });
});

// ---------------------------------------------------------------------------
// Page B: /admin/venues/[id] (step 6). Address is deliberately never selected.
// ---------------------------------------------------------------------------

const ADMIN_VENUE_DETAIL_SELECT =
  'id, name, city, description, photos, instagram_url, x_url, maps_url, contact_email, contact_phone, owner_id, review_status, review_reason, reviewed_at, reviewed_by, submitted_at, is_hidden, hidden_reason, hidden_at, hidden_by, is_suspended, suspension_reason, suspended_at, suspended_by, created_at, updated_at, cancel_cutoff_hours';

type AdminVenueDetailResult = { status: 200; body: AdminVenueDetail } | { status: 404 | 500; error: string };

const VENUE_LOAD_FAILED = 'The venue could not be loaded. Please try again.';

// Shared by GET and PATCH on /api/admin/manage/venues/:id.
async function loadAdminVenueDetail(id: string): Promise<AdminVenueDetailResult> {
  const { data: venue, error } = await supabaseAdmin
    .from('venues')
    .select(ADMIN_VENUE_DETAIL_SELECT)
    .eq('id', id)
    .maybeSingle();

  if (error) {
    console.error('[admin] venue detail:', error.message);
    return { status: 500, error: VENUE_LOAD_FAILED };
  }
  if (!venue) {
    return { status: 404, error: 'Venue not found' };
  }

  // Owner plus the admins behind the review / hide / suspension stamps, in one lookup.
  const userIds = Array.from(
    new Set([venue.owner_id, venue.reviewed_by, venue.hidden_by, venue.suspended_by].filter(Boolean))
  ) as string[];
  const users: Record<string, { name: string; email: string }> = {};
  if (userIds.length > 0) {
    const { data: userRows, error: usersError } = await supabaseAdmin
      .from('users')
      .select('id, name, email')
      .in('id', userIds);

    if (usersError) {
      console.error('[admin] venue detail users:', usersError.message);
      return { status: 500, error: VENUE_LOAD_FAILED };
    }
    (userRows ?? []).forEach((u: { id: string; name: string; email: string }) => {
      users[u.id] = { name: u.name, email: u.email };
    });
  }

  const { reviewed_by, hidden_by, suspended_by, ...rest } = venue;
  return {
    status: 200,
    body: {
      ...rest,
      photos: Array.isArray(venue.photos) ? venue.photos : [],
      owner_name: users[venue.owner_id]?.name ?? null,
      owner_email: users[venue.owner_id]?.email ?? null,
      reviewed_by_name: users[reviewed_by]?.name ?? null,
      hidden_by_name: users[hidden_by]?.name ?? null,
      suspended_by_name: users[suspended_by]?.name ?? null,
      allowed_cities: VENUE_CITIES,
    },
  };
}

app.get('/api/admin/manage/venues/:id', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  const result = await loadAdminVenueDetail(id);
  if (result.status === 200) {
    res.status(200).json(result.body);
  } else {
    res.status(result.status).json({ error: result.error });
  }
});

// All-time activity for the Page B "Pulse" panel (step 7, migration 028). The
// SQL function applies the migration 019 rules; this route only maps its
// { success, error } result (unknown venue -> 404). Never selects address.
app.get('/api/admin/manage/venues/:id/stats', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  await runVenueReviewAction(res, 'admin_venue_stats', { p_venue_id: id });
});

// What an admin may edit (step 6c). Anything else in the body is a 400, so a
// typo or an attempt at owner_id / moderation columns / address never silently
// "succeeds". Works in every status, including suspended. Only the keys sent
// are validated and written (an untouched legacy photo is never re-checked).
// The owner is not notified of admin edits (decided: deferred).
const ADMIN_EDITABLE_KEYS: readonly string[] = [...VENUE_DETAIL_FIELDS, ...VENUE_EDITABLE_FIELDS, 'photos'];

app.patch('/api/admin/manage/venues/:id', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ error: 'Request body must be an object' });
    return;
  }
  const unknownKeys = Object.keys(body).filter((key) => !ADMIN_EDITABLE_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    res.status(400).json({ error: `Cannot edit: ${unknownKeys.join(', ')}` });
    return;
  }

  const { data: current, error: currentError } = await supabaseAdmin
    .from('venues')
    .select('city, photos')
    .eq('id', id)
    .maybeSingle();
  if (currentError) {
    sendDbError(res, currentError);
    return;
  }
  if (!current) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  const validated = validateVenueFields(body as Record<string, unknown>, {
    currentCity: current.city,
    allowPhotos: true,
  });
  if ('error' in validated) {
    res.status(400).json({ error: validated.error });
    return;
  }

  const { data: updated, error: updateError } = await supabaseAdmin
    .from('venues')
    .update(validated.updates)
    .eq('id', id)
    .select('id')
    .maybeSingle();
  if (updateError) {
    sendDbError(res, updateError);
    return;
  }
  if (!updated) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  // Files of uploaded photos the admin took off the list are deleted.
  if (validated.updates.photos) {
    await removeDroppedPhotos(supabaseAdmin, id, current.photos ?? [], validated.updates.photos);
  }

  const result = await loadAdminVenueDetail(id);
  if (result.status === 200) {
    res.status(200).json(result.body);
  } else {
    res.status(result.status).json({ error: result.error });
  }
});

// rejected -> pending (migration 018). The venue re-enters the queue with a
// fresh submitted_at; the earlier note is kept.
app.post('/api/admin/manage/venues/:id/reopen', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  await runVenueReviewAction(res, 'admin_reopen_venue', {
    p_venue_id: id,
    p_admin_id: req.userId,
  });
});

// Hide / unhide (migration 026). Allowed in any review state, but not while
// suspended: the suspension has to be lifted first. The suspended check is a
// read before the RPC (the RPC itself stays status-agnostic so the older
// /home routes behave as before); the worst a race can do is hide a venue that
// was suspended a moment earlier, which is harmless.
async function refuseIfSuspended(res: Response, id: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('venues')
    .select('is_suspended')
    .eq('id', id)
    .maybeSingle();

  if (error) {
    sendDbError(res, error);
    return true;
  }
  if (!data) {
    res.status(404).json({ error: 'Venue not found' });
    return true;
  }
  if (data.is_suspended) {
    res.status(409).json({ error: 'A suspended venue cannot be hidden or unhidden. Lift the suspension first.' });
    return true;
  }
  return false;
}

app.post('/api/admin/manage/venues/:id/hide', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  const parsed = parseReviewReason(req.body);
  if ('error' in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  if (await refuseIfSuspended(res, id)) return;

  await runVenueReviewAction(res, 'admin_hide_venue', {
    p_venue_id: id,
    p_reason: parsed.reason,
    p_admin_id: req.userId,
  });
});

app.post('/api/admin/manage/venues/:id/unhide', async (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Venue not found' });
    return;
  }

  if (await refuseIfSuspended(res, id)) return;

  await runVenueReviewAction(res, 'admin_unhide_venue', {
    p_venue_id: id,
    p_admin_id: req.userId,
  });
});

app.get('/api/admin/stats', requireUser, requireRole('admin'), async (_req: AuthedRequest, res: Response) => {
  const { data, error } = await supabaseAdmin.rpc('get_platform_stats');

  if (error) {
    return sendDbError(res, error);
  }

  return res.status(200).json(data);
});

app.patch('/api/users/me', requireUser, async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const body = (req.body ?? {}) as Record<string, unknown>;

  const forbiddenKeysPresent = FORBIDDEN_PROFILE_FIELDS.filter((key) => key in body);
  if (forbiddenKeysPresent.length > 0) {
    res.status(400).json({
      error: `Cannot update field(s): ${forbiddenKeysPresent.join(', ')}`,
    });
    return;
  }

  const updates: Partial<Record<ProfileEditableField, string | null>> = {};

  for (const field of PROFILE_EDITABLE_FIELDS) {
    if (!(field in body)) {
      continue;
    }
    const raw = body[field];
    if (raw !== null && typeof raw !== 'string') {
      res.status(400).json({ error: `${field} must be a string` });
      return;
    }
    const trimmed: string | null = typeof raw === 'string' ? raw.trim() : null;
    updates[field] = trimmed === '' ? null : trimmed;
  }

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: 'No editable fields provided' });
    return;
  }

  if (updates.phone && !/^\+?[0-9]{10,15}$/.test(updates.phone)) {
    res.status(400).json({ error: 'Invalid phone number format' });
    return;
  }

  if (updates.bio && updates.bio.length > 500) {
    res.status(400).json({ error: 'Bio must be 500 characters or fewer' });
    return;
  }

  if (updates.contact_email && !/^[^@]+@[^@]+\.[^@]+$/.test(updates.contact_email)) {
    res.status(400).json({ error: 'Invalid contact email format' });
    return;
  }

  for (const urlField of ['youtube_url', 'x_url', 'instagram_url', 'maps_url'] as const) {
    const value = updates[urlField];
    if (value && !/^https?:\/\//i.test(value)) {
      res.status(400).json({ error: `${urlField} must start with http:// or https://` });
      return;
    }
  }

  const { data, error } = await supabaseAdmin
    .from('users')
    .update(updates)
    .eq('id', userId)
    .select('id, name, email, phone, bio, contact_email, youtube_url, x_url, instagram_url, maps_url, role, created_at')
    .single();

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

interface BookingRow {
  id: string;
  slots_booked: number;
  booking_status: string;
  payment_status: string;
  booked_at: string;
  shows: {
    id: string;
    venue_id: string;
    date: string;
    start_time: string;
    end_time: string;
    spot_type: 'busking' | 'non_busking';
    total_spots: number;
    available_spots: number;
    charge: number;
    venues: {
      id: string;
      name: string;
      address: string;
      city: string;
      photos: string[];
      description: string;
    } | null;
  } | null;
}

const BOOKING_SELECT =
  'id, slots_booked, booking_status, payment_status, booked_at, shows:show_id(id, venue_id, date, start_time, end_time, spot_type, total_spots, available_spots, charge, venues(id, name, address, city, photos, description))';

function serializeBooking(row: BookingRow) {
  return {
    id: row.id,
    slots_booked: row.slots_booked,
    booking_status: row.booking_status,
    payment_status: row.payment_status,
    booked_at: row.booked_at,
    show: row.shows,
    venue: row.shows?.venues ?? null,
  };
}

app.get('/api/me/bookings/pending', requireUser, async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;

  const { data, error } = await supabaseAdmin
    .from('bookings')
    .select(BOOKING_SELECT)
    .eq('comedian_id', userId)
    .in('booking_status', ['awaiting_confirmation', 'confirmed_awaiting_comedian'])
    .order('booked_at', { ascending: false });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(((data ?? []) as unknown as BookingRow[]).map(serializeBooking));
});

app.post('/api/bookings/:id/cancel', requireUser, async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;

  const { data, error } = await supabaseAdmin.rpc('comedian_cancel_booking', {
    p_booking_id: id,
    p_comedian_id: userId,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

app.post('/api/bookings/:id/decline', requireUser, async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;

  const { data, error } = await supabaseAdmin.rpc('comedian_decline_booking', {
    p_booking_id: id,
    p_comedian_id: userId,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

const SPOT_SELECT =
  'id, venue_producer_id, date, start_time, end_time, spot_type, total_spots, available_spots, price, is_cancelled, cancellation_message, created_at';

async function venuesByProducerIds(
  producerIds: string[]
): Promise<Record<string, { id: string; name: string; cancel_cutoff_hours: number }>> {
  if (producerIds.length === 0) {
    return {};
  }

  const { data } = await supabaseAdmin
    .from('venues')
    .select('id, owner_id, name, cancel_cutoff_hours')
    .in('owner_id', producerIds);

  const map: Record<string, { id: string; name: string; cancel_cutoff_hours: number }> = {};
  (data ?? []).forEach((v: { id: string; owner_id: string; name: string; cancel_cutoff_hours: number }) => {
    map[v.owner_id] = { id: v.id, name: v.name, cancel_cutoff_hours: v.cancel_cutoff_hours };
  });
  return map;
}

// The instant an accepted spot stops being cancellable by the comedian:
// show start (date + start_time, India time, which has no daylight saving so a
// fixed +05:30 is exact) minus the cutoff locked at acceptance (migration 029).
// Mirrors comedian_cancel_spot_request. Null when either part is unknown.
function cancelByIso(spot: Record<string, unknown> | null | undefined, cutoffHours: number | null): string | null {
  if (!spot || cutoffHours === null || cutoffHours === undefined) {
    return null;
  }
  const { date, start_time: startTime } = spot;
  if (typeof date !== 'string' || typeof startTime !== 'string') {
    return null;
  }
  const startMs = Date.parse(`${date}T${startTime.slice(0, 8)}+05:30`);
  if (Number.isNaN(startMs)) {
    return null;
  }
  return new Date(startMs - cutoffHours * 3600 * 1000).toISOString();
}

app.get('/api/spots', async (_req: Request, res: Response) => {
  const { data: venues, error: venuesError } = await publicVenueFilters(
    supabase.from('venues').select('id, owner_id')
  ).not('owner_id', 'is', null);

  if (venuesError) {
    sendDbError(res, venuesError);
    return;
  }

  const venueIdByOwnerId: Record<string, string> = {};
  (venues ?? []).forEach((v: { id: string; owner_id: string }) => {
    venueIdByOwnerId[v.owner_id] = v.id;
  });

  const ownerIds = Object.keys(venueIdByOwnerId);
  if (ownerIds.length === 0) {
    res.status(200).json([]);
    return;
  }

  // Compatibility shim for the (not-yet-updated) comedian-facing /venues
  // pages: hosting pools are excluded so their flat busking/non_busking-only
  // shape keeps working unmodified. See specs/venue-dashboard.md §9.3.
  const today = new Date().toISOString().slice(0, 10);
  const { data: spots, error: spotsError } = await supabaseAdmin
    .from('spots')
    .select(SPOT_SELECT)
    .in('venue_producer_id', ownerIds)
    .eq('is_cancelled', false)
    .neq('spot_type', 'hosting')
    .gte('date', today)
    .order('date', { ascending: true })
    .order('start_time', { ascending: true });

  if (spotsError) {
    sendDbError(res, spotsError);
    return;
  }

  const results = (spots ?? []).map((spot: {
    id: string;
    venue_producer_id: string;
    date: string;
    start_time: string;
    end_time: string;
    spot_type: 'busking' | 'non_busking';
    total_spots: number;
    available_spots: number;
    price: number | null;
  }) => ({
    id: spot.id,
    venue_id: venueIdByOwnerId[spot.venue_producer_id],
    date: spot.date,
    start_time: spot.start_time,
    end_time: spot.end_time,
    spot_type: spot.spot_type,
    total_spots: spot.total_spots,
    available_spots: spot.available_spots,
    charge: spot.price ?? 0,
  }));

  res.status(200).json(results);
});

// Extracts and validates the 3-pool body shared by create/edit. Returns
// either the normalized fields or an error string. See
// specs/venue-dashboard.md §9 for the busking/non_busking/hosting model.
function parsePoolsBody(body: Record<string, unknown>):
  | {
      error: string;
    }
  | {
      error?: undefined;
      buskingSpots: number;
      buskingPrice: number | null;
      nonBuskingSpots: number;
      nonBuskingPrice: number | null;
      hosting: boolean;
      hostingPrice: number | null;
    } {
  const { busking_spots, busking_price, non_busking_spots, non_busking_price, hosting, hosting_price } = body;

  if (typeof busking_spots !== 'number' || !Number.isInteger(busking_spots) || busking_spots < 0 || busking_spots > 100) {
    return { error: 'busking_spots must be an integer between 0 and 100' };
  }
  if (typeof non_busking_spots !== 'number' || !Number.isInteger(non_busking_spots) || non_busking_spots < 0 || non_busking_spots > 100) {
    return { error: 'non_busking_spots must be an integer between 0 and 100' };
  }
  if (typeof hosting !== 'boolean') {
    return { error: 'hosting must be a boolean' };
  }
  if (busking_spots === 0 && non_busking_spots === 0 && !hosting) {
    return { error: 'At least one of busking, non-busking, or hosting must have a spot' };
  }

  // A pool that has places must carry a price: Free is sent as 0, never left
  // out (migration 031d enforces the same rule in the database). A pool with
  // no places ignores its price, so a missing one is fine there. The range is
  // the one price_to_paise accepts: 0 to 10000 rupees, at most 2 decimals.
  function normalizePrice(value: unknown, label: string, required: boolean): number | null | { error: string } {
    if (value === undefined || value === null || value === '') {
      return required ? { error: `${label} is required: send 0 for Free` } : null;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10000) {
      return { error: `${label} must be a number from 0 to 10000` };
    }
    if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) {
      return { error: `${label} can have at most 2 decimal places` };
    }
    return value;
  }

  const buskingPrice = normalizePrice(busking_price, 'busking_price', busking_spots > 0);
  if (buskingPrice !== null && typeof buskingPrice === 'object') return buskingPrice;
  const nonBuskingPrice = normalizePrice(non_busking_price, 'non_busking_price', non_busking_spots > 0);
  if (nonBuskingPrice !== null && typeof nonBuskingPrice === 'object') return nonBuskingPrice;
  const hostingPrice = normalizePrice(hosting_price, 'hosting_price', hosting);
  if (hostingPrice !== null && typeof hostingPrice === 'object') return hostingPrice;

  return {
    buskingSpots: busking_spots,
    buskingPrice: buskingPrice as number | null,
    nonBuskingSpots: non_busking_spots,
    nonBuskingPrice: nonBuskingPrice as number | null,
    hosting,
    hostingPrice: hostingPrice as number | null,
  };
}

const VENUE_SHOW_SELECT =
  'id, venue_producer_id, date, start_time, end_time, is_cancelled, cancellation_message, created_at, spots(id, date, start_time, end_time, spot_type, total_spots, available_spots, price, is_cancelled, cancellation_message, created_at)';

type VenueShowRow = {
  id: string;
  venue_producer_id: string;
  date: string;
  start_time: string;
  end_time: string;
  is_cancelled: boolean;
  cancellation_message: string | null;
  created_at: string;
  spots: {
    id: string;
    date: string;
    start_time: string;
    end_time: string;
    spot_type: 'busking' | 'non_busking' | 'hosting';
    total_spots: number;
    available_spots: number;
    price: number | null;
    is_cancelled: boolean;
    cancellation_message: string | null;
    created_at: string;
  }[];
};

// Reshapes the joined venue_shows + spots rows into the VenueShow shape
// (packages/types) the dashboard UI consumes: one named slot per pool
// type, null when that pool has no active row. Each pool includes its own
// date/start_time/end_time (denormalized from the show, see
// specs/venue-dashboard.md §9.1) since RequestsPanel keys off a pool's own
// spots.id and needs those fields directly on it.
function toVenueShow(row: VenueShowRow) {
  const activePool = (type: 'busking' | 'non_busking' | 'hosting') => {
    const pool = row.spots.find((s) => s.spot_type === type && !s.is_cancelled);
    return pool ? { ...pool, venue_producer_id: row.venue_producer_id } : null;
  };

  return {
    id: row.id,
    venue_producer_id: row.venue_producer_id,
    date: row.date,
    start_time: row.start_time,
    end_time: row.end_time,
    is_cancelled: row.is_cancelled,
    cancellation_message: row.cancellation_message,
    created_at: row.created_at,
    busking: activePool('busking'),
    non_busking: activePool('non_busking'),
    hosting: activePool('hosting'),
  };
}

app.post('/api/venue-shows', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { date, start_time, end_time } = body;

  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'date must be a YYYY-MM-DD string' });
    return;
  }
  if (typeof start_time !== 'string' || typeof end_time !== 'string') {
    res.status(400).json({ error: 'start_time and end_time are required' });
    return;
  }
  if (start_time >= end_time) {
    res.status(400).json({ error: 'end_time must be after start_time' });
    return;
  }

  const pools = parsePoolsBody(body);
  if (pools.error !== undefined) {
    res.status(400).json({ error: pools.error });
    return;
  }

  // Optional: save the venue's reserved list and publish the show, or neither (migration 039).
  let reserved: ReservedChange | null = null;
  if (body.reserved !== undefined) {
    const parsed = parseReservedChange(body.reserved);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    reserved = parsed.change;
  }

  const showArgs = {
    p_venue_producer_id: userId,
    p_date: date,
    p_start_time: start_time,
    p_end_time: end_time,
    p_busking_spots: pools.buskingSpots,
    p_busking_price: pools.buskingPrice,
    p_non_busking_spots: pools.nonBuskingSpots,
    p_non_busking_price: pools.nonBuskingPrice,
    p_hosting: pools.hosting,
    p_hosting_price: pools.hostingPrice,
  };
  const { data, error } = reserved
    ? await supabaseAdmin.rpc('create_show_reserved', {
        ...showArgs, p_allow_all: reserved.allowAll, p_keep: reserved.keep, p_add: reserved.add,
      })
    : await supabaseAdmin.rpc('create_show', showArgs);

  if (error) {
    sendDbError(res, error);
    return;
  }
  // A refused list carries a code; a refused show carries only its message.
  if (data?.code && answerReservedFailure(res, data)) return;
  if (!data?.success) {
    res.status(400).json({ error: data?.error ?? 'Failed to create show' });
    return;
  }

  res.status(200).json(data);
});

app.get('/api/venue-shows/mine', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;

  // Cancelled shows drop off this list once their own date has passed,
  // regardless of when they were cancelled. Active shows are unaffected —
  // they keep showing regardless of date. See specs/venue-dashboard.md §5.1.
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await supabaseAdmin
    .from('venue_shows')
    .select(VENUE_SHOW_SELECT)
    .eq('venue_producer_id', userId)
    .or(`is_cancelled.eq.false,date.gte.${today}`)
    .order('date', { ascending: true })
    .order('start_time', { ascending: true });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(((data ?? []) as unknown as VenueShowRow[]).map(toVenueShow));
});

app.get('/api/venue-producer/notices', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;

  const { data, error } = await supabaseAdmin
    .from('venue_notices')
    .select('id, venue_id, venue_name, reason, created_at')
    .eq('owner_id', userId)
    .order('created_at', { ascending: false });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data ?? []);
});

app.post('/api/venue-shows/:id/cancel', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;
  const message = typeof req.body?.message === 'string' ? req.body.message : undefined;

  const { data, error } = await supabaseAdmin.rpc('cancel_show', {
    p_show_id: id,
    p_venue_producer_id: userId,
    p_message: message,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

app.post('/api/venue-shows/:id/edit', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { date } = body;

  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'date must be a YYYY-MM-DD string' });
    return;
  }

  const pools = parsePoolsBody(body);
  if (pools.error !== undefined) {
    res.status(400).json({ error: pools.error });
    return;
  }

  const { data, error } = await supabaseAdmin.rpc('update_show', {
    p_show_id: id,
    p_venue_producer_id: userId,
    p_date: date,
    p_busking_spots: pools.buskingSpots,
    p_busking_price: pools.buskingPrice,
    p_non_busking_spots: pools.nonBuskingSpots,
    p_non_busking_price: pools.nonBuskingPrice,
    p_hosting: pools.hosting,
    p_hosting_price: pools.hostingPrice,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

app.get('/api/spots/:id/requests', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;

  const { data: spot, error: spotError } = await supabaseAdmin
    .from('spots')
    .select(SPOT_SELECT)
    .eq('id', id)
    .maybeSingle();

  if (spotError) {
    sendDbError(res, spotError);
    return;
  }
  if (!spot || spot.venue_producer_id !== userId) {
    res.status(404).json({ error: 'Spot not found' });
    return;
  }

  const { data: requests, error: requestsError } = await supabaseAdmin
    .from('spot_requests')
    .select('id, spot_id, comedian_id, status, venue_message, requested_at, decided_at, show_id')
    .eq('spot_id', id)
    // id is a deterministic tiebreaker for identical requested_at values.
    .order('requested_at', { ascending: true })
    .order('id', { ascending: true });

  if (requestsError) {
    sendDbError(res, requestsError);
    return;
  }

  const comedianIds = (requests ?? []).map((r) => r.comedian_id);
  type ComedianInfo = {
    name: string;
    instagram_url: string | null;
    x_url: string | null;
    youtube_url: string | null;
    contact_email: string | null;
  };
  let comedianInfo: Record<string, ComedianInfo> = {};
  if (comedianIds.length > 0) {
    const { data: comedians } = await supabaseAdmin
      .from('users')
      .select('id, name, instagram_url, x_url, youtube_url, contact_email')
      .in('id', comedianIds);
    (comedians ?? []).forEach(
      (c: { id: string } & ComedianInfo) => {
        comedianInfo[c.id] = {
          name: c.name,
          instagram_url: c.instagram_url,
          x_url: c.x_url,
          youtube_url: c.youtube_url,
          contact_email: c.contact_email,
        };
      }
    );
  }

  // A pending/waitlisted request is "blocked" when the same comedian is already
  // accepted for another spot in the same show. It stays acceptable: accepting
  // it is a swap (see accept_spot_request, migration 017a).
  const blockedBy: Record<string, { request_id: string; spot_type: string }> = {};
  const waitingRows = (requests ?? []).filter((r) => r.status === 'pending' || r.status === 'waitlisted');
  if (waitingRows.length > 0) {
    const { data: acceptedSiblings, error: siblingsError } = await supabaseAdmin
      .from('spot_requests')
      .select('id, comedian_id, spots:spot_id(spot_type)')
      .eq('show_id', waitingRows[0].show_id)
      .eq('status', 'accepted')
      .in('comedian_id', waitingRows.map((r) => r.comedian_id));

    if (siblingsError) {
      sendDbError(res, siblingsError);
      return;
    }

    (acceptedSiblings as unknown as Array<{ id: string; comedian_id: string; spots: { spot_type: string } | null }> ?? []).forEach(
      (s) => {
        if (s.spots) {
          blockedBy[s.comedian_id] = { request_id: s.id, spot_type: s.spots.spot_type };
        }
      }
    );
  }

  // Waiting requests that cannot be accepted because the comedian is off this show's reserved
  // list (migration 039). Cosmetic: the accept itself is checked in SQL.
  const offList = new Set<string>();
  if (spot.spot_type !== 'busking' && waitingRows.length > 0) {
    const showId = waitingRows[0].show_id;
    const [access, listed] = await Promise.all([
      supabaseAdmin.from('show_access').select('allow_all').eq('show_id', showId).maybeSingle(),
      supabaseAdmin.from('show_reserved_comedians').select('comedian_id').eq('show_id', showId),
    ]);
    if (access.error || listed.error) {
      sendDbError(res, (access.error ?? listed.error)!);
      return;
    }
    if (access.data && !access.data.allow_all) {
      const allowed = new Set((listed.data ?? []).map((l) => l.comedian_id));
      waitingRows.forEach((r) => {
        if (!allowed.has(r.comedian_id)) offList.add(r.id);
      });
    }
  }

  const enriched = (requests ?? []).map(({ show_id: _showId, ...r }) => ({
    ...r,
    not_reserved: offList.has(r.id),
    blocked_by:
      r.status === 'pending' || r.status === 'waitlisted' ? (blockedBy[r.comedian_id] ?? null) : null,
    comedian_name: comedianInfo[r.comedian_id]?.name,
    comedian_instagram_url: comedianInfo[r.comedian_id]?.instagram_url ?? null,
    comedian_x_url: comedianInfo[r.comedian_id]?.x_url ?? null,
    comedian_youtube_url: comedianInfo[r.comedian_id]?.youtube_url ?? null,
    comedian_contact_email: comedianInfo[r.comedian_id]?.contact_email ?? null,
  }));

  const grouped = {
    pending: enriched.filter((r) => r.status === 'pending'),
    accepted: enriched.filter((r) => r.status === 'accepted'),
    waitlisted: enriched.filter((r) => r.status === 'waitlisted'),
    cancelled_by_comedian: enriched.filter((r) => r.status === 'cancelled_by_comedian'),
    cancelled_by_venue: enriched.filter((r) => r.status === 'cancelled_by_venue'),
  };

  res.status(200).json({ spot, requests: grouped });
});

app.post('/api/spot-requests', requireUser, requireRole('comedian'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const spotId = typeof req.body?.spot_id === 'string' ? req.body.spot_id : undefined;

  if (!spotId) {
    res.status(400).json({ error: 'spot_id is required' });
    return;
  }

  const { data, error } = await supabaseAdmin.rpc('apply_to_spot', {
    p_spot_id: spotId,
    p_comedian_id: userId,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

app.post('/api/spot-requests/:id/accept', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;
  const message = typeof req.body?.message === 'string' ? req.body.message : undefined;
  const swapFromRequestId =
    typeof req.body?.swap_from_request_id === 'string' ? req.body.swap_from_request_id : undefined;

  const { data, error } = await supabaseAdmin.rpc('accept_spot_request', {
    p_request_id: id,
    p_venue_producer_id: userId,
    p_message: message,
    p_swap_from_request_id: swapFromRequestId,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

app.post('/api/spot-requests/:id/venue-cancel', requireUser, requireRole('venue_producer'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;
  const message = typeof req.body?.message === 'string' ? req.body.message : undefined;

  const { data, error } = await supabaseAdmin.rpc('venue_cancel_spot_request', {
    p_request_id: id,
    p_venue_producer_id: userId,
    p_message: message,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

app.post('/api/spot-requests/:id/cancel', requireUser, requireRole('comedian'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;
  const { id } = req.params;

  const { data, error } = await supabaseAdmin.rpc('comedian_cancel_spot_request', {
    p_request_id: id,
    p_comedian_id: userId,
  });

  if (error) {
    sendDbError(res, error);
    return;
  }

  res.status(200).json(data);
});

app.get('/api/spot-requests/mine', requireUser, requireRole('comedian'), async (req: AuthedRequest, res: Response) => {
  const userId = req.userId as string;

  // cancelled_by_venue requests drop off the comedian's view 24h after the
  // cancellation (decided_at is overwritten on every status transition, so
  // it doubles as the cancellation timestamp for this status). All other
  // statuses are unaffected by this cutoff.
  const cancelledVisibilityCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const { data: requests, error } = await supabaseAdmin
    .from('spot_requests')
    .select(`id, spot_id, show_id, comedian_id, status, venue_message, edit_notice, edit_notice_at, requested_at, decided_at, price_paise_at_accept, cancel_cutoff_hours_at_accept, spots:spot_id(${SPOT_SELECT})`)
    .eq('comedian_id', userId)
    .or(`status.neq.cancelled_by_venue,decided_at.gt.${cancelledVisibilityCutoff}`)
    .order('requested_at', { ascending: false });

  if (error) {
    sendDbError(res, error);
    return;
  }

  type RequestRow = {
    id: string;
    spot_id: string;
    show_id: string;
    comedian_id: string;
    status: string;
    venue_message: string | null;
    edit_notice: string | null;
    edit_notice_at: string | null;
    requested_at: string;
    decided_at: string | null;
    price_paise_at_accept: number | null;
    cancel_cutoff_hours_at_accept: number | null;
    spots: Record<string, unknown> & { venue_producer_id: string };
  };

  const rows = (requests ?? []) as unknown as RequestRow[];
  const producerIds = rows.map((r) => r.spots?.venue_producer_id).filter(Boolean);
  const venues = await venuesByProducerIds(producerIds);

  // The comedian's own accepted request per show, so their other (pending or
  // waitlisted) requests in that show can be flagged as blocked. All of the
  // comedian's non-expired requests are already in `rows`.
  const acceptedSpotTypeByShow: Record<string, string> = {};
  rows.forEach((r) => {
    if (r.status === 'accepted' && typeof r.spots?.spot_type === 'string') {
      acceptedSpotTypeByShow[r.show_id] = r.spots.spot_type;
    }
  });

  const result = rows.map((r) => ({
    id: r.id,
    spot_id: r.spot_id,
    comedian_id: r.comedian_id,
    status: r.status,
    blocked_by_spot_type:
      r.status === 'pending' || r.status === 'waitlisted' ? (acceptedSpotTypeByShow[r.show_id] ?? null) : null,
    venue_message: r.venue_message,
    edit_notice: r.edit_notice,
    edit_notice_at: r.edit_notice_at,
    requested_at: r.requested_at,
    decided_at: r.decided_at,
    // Terms locked when the request was accepted (migration 029). Both are
    // null for every other status. The price is in paise (0 = free, null on an
    // accepted row = an invalid price that billing will not charge).
    price_paise_at_accept: r.status === 'accepted' ? r.price_paise_at_accept : null,
    cancel_cutoff_hours_at_accept: r.status === 'accepted' ? r.cancel_cutoff_hours_at_accept : null,
    cancel_by: r.status === 'accepted' ? cancelByIso(r.spots, r.cancel_cutoff_hours_at_accept) : null,
    // The venue's cutoff right now: what will be locked if a pending or
    // waitlisted request is accepted today.
    venue_cancel_cutoff_hours: venues[r.spots?.venue_producer_id]?.cancel_cutoff_hours ?? null,
    spot: r.spots,
    venue_id: venues[r.spots?.venue_producer_id]?.id ?? null,
    venue_name: venues[r.spots?.venue_producer_id]?.name ?? 'Venue',
  }));

  res.status(200).json(result);
});

const billingLimits = createBillingLimits();
// Owner billing routes (manual-payment flow, Step 3): /api/owner/billing/*
registerOwnerBillingRoutes(app, { requireUser, requireRole, supabaseAdmin, limits: billingLimits });

// Sent bills as the venue owner sees them, and the owner's accept or reject.
registerOwnerDecisionRoutes(app, { requireUser, requireRole, supabaseAdmin, limits: billingLimits });
// Comedian billing routes (Step 4): /api/me/bills, /api/me/billing-status, /api/me/notifications
registerComedianBillingRoutes(app, { requireUser, requireRole, supabaseAdmin, limits: billingLimits });

registerOnboardingRoute(app, { requireUser, supabaseAdmin });
// Review requests, replies, revisions and clearing a bill.
registerBillReviewRoutes(app, { requireUser, requireRole, supabaseAdmin, limits: billingLimits });
// Admin payment routes (/api/admin/payments/*): below the /api/admin guard above, which authorises them.
const proofStorage = createProofStorage(supabaseAdmin);
registerAdminBillingRoutes(app, { supabaseAdmin, storage: proofStorage, limits: billingLimits });
// The venue's payment QR: /api/owner/billing/qr, /api/me/bills/:id/qr, /api/admin/payments/venues/:id/qr
registerPaymentQrRoutes(app, { requireUser, requireRole, supabaseAdmin, limits: billingLimits });
registerVenuePhotoRoutes(app, { requireUser, requireRole, supabaseAdmin, limits: billingLimits });
registerAdminPaymentQrRoutes(app, { supabaseAdmin, limits: billingLimits });
// Admin account routes (Step 10): /api/admin/accounts/* and /api/admin/dues-overrides, under the same guard.
registerAdminAccountRoutes(app, { supabaseAdmin, limits: billingLimits });
// Dues block (Step 9): /api/owner/billing/dues and /api/me/dues-status
registerDuesRoutes(app, { requireUser, requireRole, supabaseAdmin, limits: billingLimits });
// Reserved comedians: /api/owner/reserved* and /api/me/reserved/*
registerReservedRoutes(app, { requireUser, requireRole, supabaseAdmin });
// Payment submission (Step 5): POST /api/me/bills/:id/submit and GET /api/billing/files/:fileId/url
registerPaymentSubmissionRoutes(app, {
  requireUser,
  requireRole,
  supabaseAdmin,
  storage: proofStorage,
  limits: billingLimits,
});

// Nothing matched, or something failed: always JSON, never a stack trace. Must stay last.
app.use(unknownRoute);
app.use(handleError);

// Billing config check (exits only when billing is on and NODE_ENV=production; see billing/startup.ts)
await runBillingStartupCheck();

app.listen(PORT, () => {
  console.log('OpenMic API running at http://localhost:' + PORT);
});
