import { randomUUID } from 'node:crypto';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BillingLimits } from './rateLimits.js';
import { MAX_FILE_BYTES, SIGNED_URL_SECONDS } from './proofStorage.js';
import { QrError, processPaymentQr } from './qrImage.js';

// The venue's payment QR: the owner uploads and removes it, the billed comedian and the admin
// see it, the admin can remove it. The files are in a private bucket (PAYMENT_QR_BUCKET, no
// storage policies) and are only handed out as short-lived signed links. The rules on which QR a
// bill carries are in migration 040.

interface QrDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'venue_producer' | 'comedian') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string; venue?: { id: string; upi: string | null } };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYABLE = ['sent', 'rejected'];

const bucket = () => process.env.PAYMENT_QR_BUCKET ?? '';

function refuse(res: Response, status: number, code: string) {
  res.status(status).json({ error: code, code });
}

function fail500(res: Response, where: string, error: { message?: string } | null) {
  console.error(`[payment-qr] ${where}:`, error?.message);
  refuse(res, 500, 'billing_request_failed');
}

/** Turns `{success:false, code}` from SQL into an HTTP error. Returns true if it answered. */
function answerIfFailed(res: Response, result: unknown): boolean {
  const r = result as { success?: boolean; code?: string } | null;
  if (r?.success === true) return false;
  const code = r?.code ?? 'billing_request_failed';
  refuse(res, code === 'not_found' || code === 'no_qr' ? 404 : code === 'state_changed' ? 409 : 400, code);
  return true;
}

async function signedUrl(supabaseAdmin: SupabaseClient, path: string): Promise<string | null> {
  if (!bucket()) return null;
  const { data, error } = await supabaseAdmin.storage.from(bucket()).createSignedUrl(path, SIGNED_URL_SECONDS);
  if (error) console.error('[payment-qr] signed url:', error.message);
  return data?.signedUrl ?? null;
}

const parseFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 1, fieldSize: 20, parts: 3 },
}).single('file');

const readBody: RequestHandler = (req, res, next) => {
  if (!req.is('multipart/form-data')) return refuse(res, 400, 'bad_upload');
  parseFile(req, res, (err: unknown) => {
    if (!err) return next();
    if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') return refuse(res, 413, 'file_too_large');
    refuse(res, 400, 'bad_upload');
  });
};

// Reading an image costs real work, so uploads are limited more tightly than other writes.
const uploadLimit = rateLimit({
  windowMs: 60 * 60_000,
  limit: 20,
  keyGenerator: (req) => (req as AuthedRequest).userId ?? 'anonymous',
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (_req, res) => refuse(res, 429, 'rate_limited'),
});

/** The bills (of those given) that have a QR which may still be shown. Empty on any error. */
export async function billsWithQr(supabaseAdmin: SupabaseClient, billIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (billIds.length === 0) return out;
  const bills = await supabaseAdmin.from('bills').select('id, payee_qr_id').in('id', billIds).not('payee_qr_id', 'is', null);
  if (bills.error) {
    console.error('[payment-qr] bills:', bills.error.message);
    return out;
  }
  const rows = (bills.data ?? []) as { id: string; payee_qr_id: string }[];
  if (rows.length === 0) return out;
  const qrs = await supabaseAdmin
    .from('venue_payment_qrs')
    .select('id')
    .in('id', rows.map((r) => r.payee_qr_id))
    .is('blocked_at', null);
  if (qrs.error) {
    console.error('[payment-qr] qrs:', qrs.error.message);
    return out;
  }
  const usable = new Set((qrs.data ?? []).map((q) => q.id as string));
  for (const r of rows) if (usable.has(r.payee_qr_id)) out.add(r.id);
  return out;
}

export function registerPaymentQrRoutes(app: Express, deps: QrDeps): void {
  const { requireUser, requireRole, supabaseAdmin, limits } = deps;
  const owner: RequestHandler[] = [requireUser, requireRole('venue_producer'), limits.byMethod];
  const base = '/api/owner/billing/qr';

  /** The caller's own venue and its saved UPI ID, before anything is read from the body. */
  const ownVenue: RequestHandler = async (req: AuthedRequest, res, next) => {
    const venues = await supabaseAdmin.from('venues').select('id').eq('owner_id', req.userId as string).limit(2);
    if (venues.error) return fail500(res, 'venue', venues.error);
    if (!venues.data || venues.data.length === 0) return refuse(res, 404, 'not_found');
    if (venues.data.length > 1) return refuse(res, 409, 'ambiguous_venue');
    const id = venues.data[0].id as string;
    const settings = await supabaseAdmin.from('venue_billing_settings').select('payee_upi_id').eq('venue_id', id).maybeSingle();
    if (settings.error) return fail500(res, 'settings', settings.error);
    req.venue = { id, upi: (settings.data?.payee_upi_id as string | null) ?? null };
    next();
  };

  app.get(base, ...owner, ownVenue, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const { data, error } = await supabaseAdmin
      .from('venue_payment_qrs')
      .select('storage_path, uploaded_at')
      .eq('venue_id', req.venue!.id)
      .is('removed_at', null)
      .maybeSingle();
    if (error) return fail500(res, 'current', error);
    const url = data ? await signedUrl(supabaseAdmin, data.storage_path as string) : null;
    res.status(200).json({ configured: bucket() !== '', qr: data ? { url, uploaded_at: data.uploaded_at as string } : null });
  });

  app.post(base, ...owner, uploadLimit, ownVenue, readBody, async (req: AuthedRequest, res: Response) => {
    const venue = req.venue!;
    if (!bucket()) return refuse(res, 503, 'qr_not_configured');
    if ((req.body as Record<string, unknown> | undefined)?.confirmed !== 'true') return refuse(res, 400, 'confirmation_required');
    if (!venue.upi) return refuse(res, 409, 'payee_missing');
    const file = req.file;
    if (!file) return refuse(res, 400, 'bad_upload');

    let png: Buffer;
    try {
      png = await processPaymentQr(file.buffer, venue.upi);
    } catch (e) {
      if (e instanceof QrError) return refuse(res, 400, e.code);
      return fail500(res, 'process', e as Error);
    }

    const path = `${venue.id}/${randomUUID()}.png`;
    const stored = await supabaseAdmin.storage.from(bucket()).upload(path, png, { contentType: 'image/png', upsert: false });
    if (stored.error) return fail500(res, 'upload', stored.error);
    const { data, error } = await supabaseAdmin.rpc('payment_qr_set', {
      p_venue_id: venue.id,
      p_actor_id: req.userId,
      p_path: path,
      p_upi: venue.upi,
    });
    if (error || (data as { success?: boolean } | null)?.success !== true) {
      // A refusal saved nothing. After an error the row may exist, so the file is left alone.
      if (!error) await supabaseAdmin.storage.from(bucket()).remove([path]);
      if (error) return fail500(res, 'save', error);
      answerIfFailed(res, data);
      return;
    }
    res.status(201).json({ success: true });
  });

  app.delete(base, ...owner, ownVenue, async (req: AuthedRequest, res: Response) => {
    const { data, error } = await supabaseAdmin.rpc('payment_qr_remove', { p_venue_id: req.venue!.id, p_actor_id: req.userId });
    if (error) return fail500(res, 'remove', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json({ success: true });
  });

  // The billed comedian, while the bill can still be paid.
  app.get('/api/me/bills/:id/qr', requireUser, requireRole('comedian'), limits.byMethod, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) return refuse(res, 404, 'not_found');
    const bill = await supabaseAdmin
      .from('bills')
      .select('payee_qr_id')
      .eq('id', id)
      .eq('comedian_id', req.userId as string)
      .in('status', PAYABLE)
      .maybeSingle();
    if (bill.error) return fail500(res, 'bill', bill.error);
    if (!bill.data?.payee_qr_id) return refuse(res, 404, 'not_found');
    const qr = await supabaseAdmin
      .from('venue_payment_qrs')
      .select('storage_path')
      .eq('id', bill.data.payee_qr_id as string)
      .is('blocked_at', null)
      .maybeSingle();
    if (qr.error) return fail500(res, 'qr', qr.error);
    if (!qr.data) return refuse(res, 404, 'not_found');
    const url = await signedUrl(supabaseAdmin, qr.data.storage_path as string);
    if (!url) return refuse(res, 503, 'qr_not_configured');
    res.status(200).json({ url });
  });
}

/** Under /api/admin, so already behind the admin guard. */
export function registerAdminPaymentQrRoutes(
  app: Express,
  deps: { supabaseAdmin: SupabaseClient; limits: BillingLimits },
): void {
  const { supabaseAdmin, limits } = deps;
  const base = '/api/admin/payments/venues/:id/qr';

  app.get(base, limits.byMethod, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) return refuse(res, 404, 'not_found');
    // The newest one not yet removed by an admin: the current QR, or the one last in use.
    const { data, error } = await supabaseAdmin
      .from('venue_payment_qrs')
      .select('storage_path, upi_id, uploaded_at, removed_at')
      .eq('venue_id', id)
      .is('blocked_at', null)
      .order('uploaded_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return fail500(res, 'admin read', error);
    res.status(200).json({
      qr: data
        ? {
            url: await signedUrl(supabaseAdmin, data.storage_path as string),
            upi_id: data.upi_id as string,
            uploaded_at: data.uploaded_at as string,
            current: data.removed_at === null,
          }
        : null,
    });
  });

  app.post(`${base}/remove`, limits.byMethod, async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) return refuse(res, 404, 'not_found');
    const { reason } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof reason !== 'string') return refuse(res, 400, 'invalid_reason');
    const { data, error } = await supabaseAdmin.rpc('payment_qr_admin_remove', {
      p_venue_id: id,
      p_admin_id: req.userId,
      p_reason: reason,
    });
    if (error) return fail500(res, 'admin remove', error);
    if (answerIfFailed(res, data)) return;
    res.status(200).json({ success: true });
  });
}
