// Makes a picked image small enough to upload: the host refuses a request over 4.5 MB in all. The
// server re-encodes to at most 2000 px anyway, so nothing it would have kept is lost at the first step.
const STEPS: ReadonlyArray<readonly [side: number, quality: number]> = [
  [2000, 0.85],
  [2000, 0.7],
  [1600, 0.7],
  [1280, 0.6],
];

/** One image sent on its own. */
export const SINGLE_UPLOAD_BYTES = 4 * 1024 * 1024;

/** The same file if it already fits; otherwise a JPEG copy. An unreadable file is left for the server to refuse. */
export async function shrinkImage(file: File, maxBytes: number): Promise<File> {
  if (file.size <= maxBytes) return file;
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    let best: Blob | null = null;
    for (const [side, quality] of STEPS) {
      const scale = Math.min(1, side / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      best = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (best && best.size <= maxBytes) break;
    }
    return best && best.size < file.size ? new File([best], "image.jpg", { type: "image/jpeg" }) : file;
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}
