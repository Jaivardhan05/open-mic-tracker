import sharp from 'sharp';
import jsQRModule from 'jsqr';
import { MAX_FILE_BYTES, sniffImage } from './proofStorage.js';

// Checking and re-encoding an uploaded payment QR. The image is read on the server: it must hold
// exactly one QR, a UPI one, paying the saved UPI ID, with no fixed amount. It is stored as a
// fresh PNG (lossless, so it still scans), without metadata.

const jsQR = jsQRModule as unknown as typeof jsQRModule.default;

const MAX_INPUT_PIXELS = 40_000_000;
const MAX_SIDE = 1600;
/** The reader is sensitive to size, so a few are tried. */
const READ_SIDES = [1600, 1000, 600];

export type QrProblem =
  | 'unsupported_type'
  | 'bad_image'
  | 'image_too_large'
  | 'file_too_large'
  | 'qr_unreadable'
  | 'qr_multiple'
  | 'qr_not_upi'
  | 'qr_wrong_upi'
  | 'qr_fixed_amount';

export class QrError extends Error {
  constructor(readonly code: QrProblem) {
    super(code);
  }
}

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The first QR found and where it is, as fractions of the image; `mask` is painted over first. */
async function readQr(png: Buffer, side: number, mask: Box | null): Promise<{ text: string; box: Box } | null> {
  const { data, info } = await sharp(png)
    .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  if (mask) {
    const x0 = Math.max(0, Math.floor(mask.left * width));
    const x1 = Math.min(width, Math.ceil((mask.left + mask.width) * width));
    const y0 = Math.max(0, Math.floor(mask.top * height));
    const y1 = Math.min(height, Math.ceil((mask.top + mask.height) * height));
    for (let y = y0; y < y1; y++) data.fill(255, (y * width + x0) * 4, (y * width + x1) * 4);
  }
  const found = jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width, height);
  if (!found) return null;
  const l = found.location;
  const corners = [l.topLeftCorner, l.topRightCorner, l.bottomLeftCorner, l.bottomRightCorner];
  const xs = corners.map((c) => c.x / width);
  const ys = corners.map((c) => c.y / height);
  const w = Math.max(...xs) - Math.min(...xs);
  const h = Math.max(...ys) - Math.min(...ys);
  return {
    text: found.data,
    box: { left: Math.min(...xs) - w * 0.04, top: Math.min(...ys) - h * 0.04, width: w * 1.08, height: h * 1.08 },
  };
}

/** Throws unless the text is a UPI payment code for `upiId` with no amount set. */
function checkUpiText(text: string, upiId: string): void {
  if (!/^upi:\/\/pay\?/i.test(text)) throw new QrError('qr_not_upi');
  const params = [...new URLSearchParams(text.slice(text.indexOf('?') + 1))].map(([k, v]) => [k.toLowerCase(), v.trim()]);
  const payees = params.filter(([k]) => k === 'pa').map(([, v]) => v.toLowerCase());
  if (payees.length !== 1 || payees[0] !== upiId.toLowerCase()) throw new QrError('qr_wrong_upi');
  if (params.some(([k, v]) => (k === 'am' || k === 'mam') && v !== '')) throw new QrError('qr_fixed_amount');
}

export async function processPaymentQr(input: Buffer, upiId: string): Promise<Buffer> {
  if (!sniffImage(input)) throw new QrError('unsupported_type');
  let png: Buffer;
  try {
    png = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate()
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .png({ compressionLevel: 9 })
      .toBuffer();
  } catch (e) {
    throw new QrError(/pixel limit/i.test((e as Error).message) ? 'image_too_large' : 'bad_image');
  }
  if (png.length > MAX_FILE_BYTES) throw new QrError('file_too_large');

  let first: { text: string; box: Box } | null = null;
  for (const side of READ_SIDES) {
    first = await readQr(png, side, null);
    if (first) break;
  }
  if (!first) throw new QrError('qr_unreadable');
  // A second code in the same picture could be the one a comedian's camera picks up.
  for (const side of READ_SIDES) {
    if (await readQr(png, side, first.box)) throw new QrError('qr_multiple');
  }
  checkUpiText(first.text, upiId);
  return png;
}
