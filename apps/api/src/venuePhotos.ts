import { randomUUID } from 'node:crypto';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { PHOTO_MAX_COUNT, photoUrlError } from '@repo/types/photoHosts.js';
import type { BillingLimits } from './payments/rateLimits.js';
import { ImageError, MAX_FILE_BYTES, reencodeImage } from './payments/proofStorage.js';

// Venue photos. The list is venues.photos (order = display order, first = cover); uploads go to a
// public Storage bucket (VENUE_PHOTO_BUCKET, no storage policies) under venues/<venue id>/. An
// owner can add only by uploading, and can only reorder or drop what is already on their venue, so
// they can never point the list at someone else's file.

const MAX_SIDE = 1280;

interface Deps {
  requireUser: RequestHandler;
  requireRole: (role: 'venue_producer') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

interface OwnVenue {
  id: string;
  photos: string[];
  suspended: boolean;
  updatedAt: string;
}

type AuthedRequest = Request & { userId?: string; ownVenue?: OwnVenue };

const bucket = () => process.env.VENUE_PHOTO_BUCKET ?? '';
const FILE_NAME = /^[0-9a-f-]{36}\.jpg$/;

function refuse(res: Response, status: number, code: string) {
  res.status(status).json({ error: code, code });
}

function fail500(res: Response, where: string, error: { message?: string } | null) {
  console.error(`[venue-photos] ${where}:`, error?.message);
  refuse(res, 500, 'photo_request_failed');
}

/** Deletes the stored files of this venue that were on `before` and are not on `after`. */
export async function removeDroppedPhotos(supabaseAdmin: SupabaseClient, venueId: string, before: string[], after: string[]) {
  if (!bucket()) return;
  const folder = `venues/${venueId}/`;
  const prefix = supabaseAdmin.storage.from(bucket()).getPublicUrl(folder).data.publicUrl;
  const paths = before
    .filter((url) => !after.includes(url) && url.startsWith(prefix) && FILE_NAME.test(url.slice(prefix.length)))
    .map((url) => folder + url.slice(prefix.length));
  if (paths.length === 0) return;
  const { error } = await supabaseAdmin.storage.from(bucket()).remove(paths);
  if (error) console.error('[venue-photos] remove:', error.message);
}

const parseFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 0, parts: 2 },
}).single('file');

const readBody: RequestHandler = (req, res, next) => {
  if (!req.is('multipart/form-data')) return refuse(res, 400, 'bad_upload');
  parseFile(req, res, (err: unknown) => {
    if (!err) return next();
    if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') return refuse(res, 413, 'file_too_large');
    refuse(res, 400, 'bad_upload');
  });
};

const uploadLimit = rateLimit({
  windowMs: 60 * 60_000,
  limit: 30,
  keyGenerator: (req) => (req as AuthedRequest).userId ?? 'anonymous',
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (_req, res) => refuse(res, 429, 'rate_limited'),
});

export function registerVenuePhotoRoutes(app: Express, deps: Deps): void {
  const { requireUser, requireRole, supabaseAdmin, limits } = deps;
  const owner: RequestHandler[] = [requireUser, requireRole('venue_producer'), limits.byMethod];
  const base = '/api/owner/venue/photos';

  const ownVenue: RequestHandler = async (req: AuthedRequest, res, next) => {
    const { data, error } = await supabaseAdmin
      .from('venues')
      .select('id, photos, is_suspended, updated_at')
      .eq('owner_id', req.userId as string)
      .limit(2);
    if (error) return fail500(res, 'venue', error);
    if (!data || data.length === 0) return refuse(res, 404, 'not_found');
    if (data.length > 1) return refuse(res, 409, 'ambiguous_venue');
    const v = data[0];
    req.ownVenue = { id: v.id, photos: v.photos ?? [], suspended: v.is_suspended === true, updatedAt: v.updated_at };
    next();
  };

  const canChange: RequestHandler = (req: AuthedRequest, res, next) => {
    if (req.ownVenue!.suspended) return refuse(res, 403, 'venue_suspended');
    next();
  };

  const view = (photos: string[], suspended: boolean) => ({
    configured: bucket() !== '',
    suspended,
    max: PHOTO_MAX_COUNT,
    photos,
  });

  /** Writes the list only if the venue has not changed since it was read. */
  async function save(venue: OwnVenue, photos: string[]): Promise<'saved' | 'changed' | string> {
    const { data, error } = await supabaseAdmin
      .from('venues')
      .update({ photos })
      .eq('id', venue.id)
      .eq('updated_at', venue.updatedAt)
      .eq('is_suspended', false)
      .select('id')
      .maybeSingle();
    if (error) return error.message;
    return data ? 'saved' : 'changed';
  }

  app.get(base, ...owner, ownVenue, (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).json(view(req.ownVenue!.photos, req.ownVenue!.suspended));
  });

  app.post(base, ...owner, uploadLimit, ownVenue, canChange, readBody, async (req: AuthedRequest, res: Response) => {
    const venue = req.ownVenue!;
    if (!bucket()) return refuse(res, 503, 'photos_not_configured');
    if (venue.photos.length >= PHOTO_MAX_COUNT) return refuse(res, 409, 'photo_limit');
    if (!req.file) return refuse(res, 400, 'bad_upload');

    let image: Buffer;
    try {
      image = (await reencodeImage(req.file.buffer, MAX_SIDE)).data;
    } catch (e) {
      if (e instanceof ImageError) return refuse(res, e.code === 'file_too_large' ? 413 : 400, e.code);
      return fail500(res, 'encode', e as Error);
    }

    const path = `venues/${venue.id}/${randomUUID()}.jpg`;
    const storage = supabaseAdmin.storage.from(bucket());
    // The name is never reused, so browsers may keep the file for a year.
    const stored = await storage.upload(path, image, { contentType: 'image/jpeg', cacheControl: '31536000', upsert: false });
    if (stored.error) return fail500(res, 'upload', stored.error);
    const url = storage.getPublicUrl(path).data.publicUrl;
    const problem = photoUrlError(url);
    const photos = [...venue.photos, url];
    const result = problem ?? (await save(venue, photos));
    if (result !== 'saved') {
      await storage.remove([path]);
      return result === 'changed' ? refuse(res, 409, 'state_changed') : fail500(res, 'save', { message: result });
    }
    res.status(201).json(view(photos, false));
  });

  // Reorder, pick the cover, delete: the body is the new list, made only of photos already there.
  app.put(base, ...owner, ownVenue, canChange, async (req: AuthedRequest, res: Response) => {
    const venue = req.ownVenue!;
    const photos: unknown = (req.body as { photos?: unknown } | undefined)?.photos;
    if (
      !Array.isArray(photos) ||
      photos.length > venue.photos.length ||
      new Set(photos).size !== photos.length ||
      !photos.every((p): p is string => typeof p === 'string' && venue.photos.includes(p))
    ) {
      return refuse(res, 400, 'bad_photo_list');
    }
    const result = await save(venue, photos);
    if (result === 'changed') return refuse(res, 409, 'state_changed');
    if (result !== 'saved') return fail500(res, 'save', { message: result });
    await removeDroppedPhotos(supabaseAdmin, venue.id, venue.photos, photos);
    res.status(200).json(view(photos, false));
  });
}
