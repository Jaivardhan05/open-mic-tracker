import { createHash, randomUUID } from 'node:crypto';
import multer from 'multer';
import type { Express, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ImageError, MAX_FILES, MAX_FILE_BYTES, SIGNED_URL_SECONDS, perceptualHash, reencodeImage } from './proofStorage.js';
import type { ProofStorage } from './proofStorage.js';
import type { BillingLimits } from './rateLimits.js';

// Payment submission (Step 5) and signed links to proof images. The SQL function in migration 033
// is the authority on who may submit, the UTR, the caps and the bill state. Nothing is read from
// the body until the caller is known to own the bill. Amounts are never read from the request.

interface SubmitDeps {
  requireUser: RequestHandler;
  requireRole: (role: 'comedian') => RequestHandler;
  supabaseAdmin: SupabaseClient;
  storage: ProofStorage;
  limits: BillingLimits;
}

type AuthedRequest = Request & { userId?: string; billRow?: BillRow };

type BillRow = { id: string; venue_id: string; status: string; revision: number; utr_required_snapshot: boolean };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A comedian's own bill in any state they can see, or one replaced by a revision (so a stale screen
// gets "this bill changed" and not "not found"); the state itself is judged later.
const VISIBLE = ['sent', 'review_requested', 'submitted', 'rejected', 'accepted', 'paid_offline', 'waived', 'closed_by_admin', 'superseded'];
const SUBMITTABLE = ['sent', 'rejected'];

function refuse(res: Response, status: number, code: string, extra: Record<string, unknown> = {}) {
  res.status(status).json({ error: code, code, ...extra });
}

function statusForCode(code: string): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'state_changed':
    case 'submission_pending':
    case 'utr_in_use':
    case 'idempotency_conflict':
      return 409;
    case 'daily_limit':
      return 429;
    default:
      return 400;
  }
}

const parseFiles = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES, fields: 4, fieldSize: 100, parts: MAX_FILES + 4 },
}).array('files', MAX_FILES);

const readBody: RequestHandler = (req, res, next) => {
  if (!req.is('multipart/form-data')) return refuse(res, 400, 'bad_upload');
  parseFiles(req, res, (err: unknown) => {
    if (!err) return next();
    const code = (err as { code?: string }).code;
    if (code === 'LIMIT_FILE_SIZE') return refuse(res, 413, 'file_too_large');
    // multer reports a 4th file in the same field as an unexpected file.
    if (code === 'LIMIT_FILE_COUNT' || code === 'LIMIT_UNEXPECTED_FILE') return refuse(res, 400, 'bad_files');
    refuse(res, 400, 'bad_upload');
  });
};

/** A Postgres or PostgREST error code means the database answered: the call did not commit. */
function databaseAnswered(error: { code?: string }): boolean {
  return typeof error.code === 'string' && /^([0-9A-Z]{5}|PGRST\d+)$/.test(error.code);
}

export function registerPaymentSubmissionRoutes(app: Express, deps: SubmitDeps): void {
  const { requireUser, requireRole, supabaseAdmin, storage, limits } = deps;

  function fail500(res: Response, where: string, error: { message?: string } | null) {
    console.error(`[submit] ${where}:`, error?.message);
    refuse(res, 500, 'billing_request_failed');
  }

  const ownBill: RequestHandler = async (req: AuthedRequest, res, next) => {
    const id = String(req.params.id ?? '');
    if (!UUID_RE.test(id)) return refuse(res, 404, 'not_found');
    const { data, error } = await supabaseAdmin
      .from('bills')
      .select('id, venue_id, status, revision, utr_required_snapshot')
      .eq('id', id)
      .eq('comedian_id', req.userId as string)
      .in('status', VISIBLE)
      .maybeSingle();
    if (error) return fail500(res, 'bill', error);
    if (!data) return refuse(res, 404, 'not_found');
    req.billRow = data as BillRow;
    next();
  };

  /** The submission already stored under this key for this bill and caller, if any. */
  async function findByKey(key: string, billId: string, userId: string) {
    const { data, error } = await supabaseAdmin
      .from('payment_submissions')
      .select('id')
      .eq('idempotency_key', key)
      .eq('bill_id', billId)
      .eq('comedian_id', userId)
      .maybeSingle();
    return { id: (data?.id as string | undefined) ?? null, error };
  }

  app.post(
    '/api/me/bills/:id/submit',
    requireUser,
    requireRole('comedian'),
    ...limits.submit,
    ownBill,
    readBody,
    async (req: AuthedRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const bill = req.billRow as BillRow;
      const userId = req.userId as string;
      const fields = (req.body ?? {}) as Record<string, unknown>;
      const files = (req.files ?? []) as Express.Multer.File[];

      const key = typeof fields.idempotency_key === 'string' ? fields.idempotency_key : '';
      const expectedStatus = typeof fields.expected_status === 'string' ? fields.expected_status : '';
      const revisionText = typeof fields.expected_revision === 'string' ? fields.expected_revision : '';
      const utr = typeof fields.utr === 'string' ? fields.utr.trim() : '';
      if (!UUID_RE.test(key) || !SUBMITTABLE.includes(expectedStatus) || !/^[1-9]\d{0,3}$/.test(revisionText)) {
        return refuse(res, 400, 'bad_request');
      }

      // A repeat of a request that already went through: answer it without storing anything.
      const prior = await findByKey(key, bill.id, userId);
      if (prior.error) return fail500(res, 'replay lookup', prior.error);
      if (prior.id) return void res.status(200).json({ submission_id: prior.id, replayed: true });

      // Cheap refusals before any image work. The SQL function checks all of these again.
      const revision = Number(revisionText);
      if (bill.status !== expectedStatus || bill.revision !== revision) {
        return refuse(res, 409, 'state_changed', { status: bill.status, revision: bill.revision });
      }
      if (utr !== '' && !/^\d{12}$/.test(utr)) return refuse(res, 400, 'invalid_utr');
      if (utr === '' && bill.utr_required_snapshot) return refuse(res, 400, 'utr_required');
      if (files.length < 1) return refuse(res, 400, 'bad_files');
      if (!storage.configured()) {
        console.error('[submit] PAYMENT_PROOF_BUCKET is not set');
        return refuse(res, 503, 'uploads_unavailable');
      }

      // One image at a time, to keep memory low. Every image must pass before anything is stored.
      const submissionId = randomUUID();
      const prepared: { path: string; data: Buffer; row: Record<string, unknown> }[] = [];
      for (let i = 0; i < files.length; i++) {
        try {
          const image = await reencodeImage(files[i].buffer);
          const path = `${bill.venue_id}/${bill.id}/${submissionId}/${randomUUID()}.jpg`;
          prepared.push({
            path,
            data: image.data,
            row: {
              storage_path: path,
              sha256: createHash('sha256').update(image.data).digest('hex'),
              phash: await perceptualHash(image.data),
              mime: 'image/jpeg',
              byte_size: image.data.length,
              width: image.width,
              height: image.height,
            },
          });
        } catch (e) {
          if (!(e instanceof ImageError)) return fail500(res, 'image', e as Error);
          return refuse(res, e.code === 'file_too_large' ? 413 : 400, e.code, { file: i + 1 });
        }
      }

      const paths = prepared.map((p) => p.path);
      for (let i = 0; i < prepared.length; i++) {
        let problem: string | null;
        try {
          problem = await storage.upload(prepared[i].path, prepared[i].data);
        } catch (e) {
          problem = (e as Error).message;
        }
        if (problem) {
          await storage.remove(paths.slice(0, i + 1));
          console.error('[submit] upload:', problem);
          return refuse(res, 502, 'upload_failed');
        }
      }

      let result: { data: unknown; error: { code?: string; message?: string } | null };
      try {
        result = await supabaseAdmin.rpc('billing_submit_payment', {
          p_bill_id: bill.id,
          p_actor_id: userId,
          p_submission_id: submissionId,
          p_utr: utr === '' ? null : utr,
          p_idempotency_key: key,
          p_files: prepared.map((p) => p.row),
          p_expected_status: expectedStatus,
          p_expected_revision: revision,
        });
      } catch (e) {
        result = { data: null, error: { message: (e as Error).message } };
      }

      if (result.error) {
        // The images are deleted only when it is certain that no submission points at them.
        if (databaseAnswered(result.error)) {
          await storage.remove(paths);
        } else {
          const found = await findByKey(key, bill.id, userId);
          if (found.id === submissionId) return void res.status(201).json({ submission_id: submissionId, replayed: false });
          if (found.id) {
            await storage.remove(paths);
            return void res.status(200).json({ submission_id: found.id, replayed: true });
          }
          // Not stored yet, but a request with no answer may still commit: keep the images.
          console.error('[submit] no answer from the database; images kept for the sweep:', paths.length);
        }
        return fail500(res, 'submit', result.error);
      }

      const r = result.data as { success?: boolean; replayed?: boolean; submission_id?: string; code?: string; status?: string; revision?: number } | null;
      if (r?.success !== true) {
        await storage.remove(paths);
        const code = r?.code ?? 'billing_failed';
        return refuse(res, statusForCode(code), code, r?.status ? { status: r.status, revision: r.revision } : {});
      }
      // Another request with the same key got there first: ours are spare copies.
      if (r.replayed) await storage.remove(paths);
      res.status(r.replayed ? 200 : 201).json({ submission_id: r.submission_id, replayed: r.replayed === true });
    },
  );

  // A short-lived link to one proof image, for the two parties of its bill only. Anyone else,
  // including an admin (who gets a separate, logged route in Step 8), sees 404.
  app.get('/api/billing/files/:fileId/url', requireUser, limits.reads, async (req: AuthedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const fileId = String(req.params.fileId ?? '');
    if (!UUID_RE.test(fileId)) return refuse(res, 404, 'not_found');
    const userId = req.userId as string;
    const file = await supabaseAdmin
      .from('submission_files')
      .select('storage_path, submission_id, deleted_at')
      .eq('id', fileId)
      .maybeSingle();
    if (file.error) return fail500(res, 'file', file.error);
    if (!file.data || file.data.deleted_at) return refuse(res, 404, 'not_found');
    const party = await supabaseAdmin
      .from('payment_submissions')
      .select('id')
      .eq('id', file.data.submission_id as string)
      .or(`comedian_id.eq.${userId},venue_owner_id.eq.${userId}`)
      .maybeSingle();
    if (party.error) return fail500(res, 'party', party.error);
    if (!party.data) return refuse(res, 404, 'not_found');
    if (!storage.configured()) return refuse(res, 503, 'uploads_unavailable');
    const url = await storage.signedUrl(file.data.storage_path as string);
    if (!url) return refuse(res, 502, 'link_failed');
    res.status(200).json({ url, expires_in: SIGNED_URL_SECONDS });
  });
}
