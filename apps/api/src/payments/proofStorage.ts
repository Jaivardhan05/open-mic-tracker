import sharp from 'sharp';
import type { SupabaseClient } from '@supabase/supabase-js';

// Proof images: checking and re-encoding uploads, and the private Storage bucket they live in.
// The bucket name comes from PAYMENT_PROOF_BUCKET. It has no storage policies, so only the
// service role can reach it; users get short-lived signed links from the API.

export const MAX_FILES = 3;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const SIGNED_URL_SECONDS = 60;
const MAX_INPUT_PIXELS = 40_000_000;
const MAX_SIDE = 2000;
const JPEG_QUALITY = 85;

export type ImageProblem = 'unsupported_type' | 'bad_image' | 'image_too_large' | 'file_too_large';

export class ImageError extends Error {
  constructor(readonly code: ImageProblem) {
    super(code);
  }
}

/** The real type, from the first bytes. The client's file name and MIME type are never used. */
export function sniffImage(b: Buffer): 'jpeg' | 'png' | 'webp' | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** 64-bit difference hash as 16 hex characters: is each pixel of a 9x8 grey copy darker than the next? */
export async function perceptualHash(image: Buffer): Promise<string> {
  const { data, info } = await sharp(image)
    .greyscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const at = (y * 9 + x) * info.channels;
      bits = (bits << 1n) | (data[at] < data[at + info.channels] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

/** Decodes the upload and writes a fresh JPEG: oriented, at most `maxSide` px a side, no metadata. */
export async function reencodeImage(input: Buffer, maxSide = MAX_SIDE): Promise<{ data: Buffer; width: number; height: number }> {
  if (!sniffImage(input)) throw new ImageError('unsupported_type');
  let out: { data: Buffer; info: { width: number; height: number } };
  try {
    out = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate() // apply the EXIF orientation before the metadata is dropped
      .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer({ resolveWithObject: true });
  } catch (e) {
    throw new ImageError(/pixel limit/i.test((e as Error).message) ? 'image_too_large' : 'bad_image');
  }
  if (out.data.length > MAX_FILE_BYTES) throw new ImageError('file_too_large');
  return { data: out.data, width: out.info.width, height: out.info.height };
}

export interface ProofStorage {
  configured(): boolean;
  upload(path: string, data: Buffer): Promise<string | null>;
  remove(paths: string[]): Promise<void>;
  signedUrl(path: string): Promise<string | null>;
}

export function createProofStorage(supabaseAdmin: SupabaseClient): ProofStorage {
  const bucket = () => process.env.PAYMENT_PROOF_BUCKET ?? '';
  return {
    configured: () => bucket() !== '',
    /** Returns an error message, or null when stored. Never overwrites. */
    async upload(path, data) {
      const { error } = await supabaseAdmin.storage.from(bucket()).upload(path, data, { contentType: 'image/jpeg', upsert: false });
      return error ? error.message : null;
    },
    // A failed delete only leaves an unused object behind (found by the manual sweep), so it is logged, not thrown.
    async remove(paths) {
      if (paths.length === 0) return;
      try {
        const { error } = await supabaseAdmin.storage.from(bucket()).remove(paths);
        if (error) console.error('[proofs] delete failed, objects left behind:', paths.length, error.message);
      } catch (e) {
        console.error('[proofs] delete failed, objects left behind:', paths.length, (e as Error).message);
      }
    },
    async signedUrl(path) {
      const { data, error } = await supabaseAdmin.storage.from(bucket()).createSignedUrl(path, SIGNED_URL_SECONDS);
      if (error) console.error('[proofs] signed url:', error.message);
      return data?.signedUrl ?? null;
    },
  };
}
