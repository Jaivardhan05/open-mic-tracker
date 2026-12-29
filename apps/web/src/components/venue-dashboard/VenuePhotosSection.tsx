"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { OwnerVenuePhotos } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import { useToast } from "@/context/ToastContext";
import { API_URL, accessToken, authorizedFetch } from "@/lib/apiClient";

const URL_PATH = "/api/owner/venue/photos";
const MAX_BYTES = 5 * 1024 * 1024;

const MESSAGES: Record<string, string> = {
  file_too_large: "The file is over 5 MB.",
  unsupported_type: "Choose a JPEG, PNG or WebP image.",
  bad_image: "That image couldn't be read.",
  image_too_large: "That image has too many pixels.",
  photo_limit: "You already have the most photos allowed. Delete one first.",
  photos_not_configured: "Photo uploads aren't set up yet.",
  venue_suspended: "Photos can't be changed while the venue is suspended.",
  state_changed: "Your venue changed while saving. Please try again.",
  rate_limited: "Too many uploads. Please try again in an hour.",
};
const FAILED = "Couldn't save your photos. Please try again.";

async function failure(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { code?: string } | null;
  return MESSAGES[body?.code ?? ""] ?? FAILED;
}

// The owner's venue photos: upload, delete, reorder and choose the cover (the first one). Collapsed
// by default, like Billing. The section always shows; buttons that can't be used are inactive.
export default function VenuePhotosSection() {
  const { showToast } = useToast();
  const [state, setState] = useState<OwnerVenuePhotos | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await authorizedFetch(URL_PATH);
      // No venue for this account: nothing to show.
      if (res.status === 404) return;
      if (!res.ok) return setError(await failure(res));
      setState((await res.json()) as OwnerVenuePhotos);
    } catch {
      setError(FAILED);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!state) return null;

  const { photos, max } = state;
  const blocked = state.suspended || busy;

  async function send(request: () => Promise<Response>, done: string) {
    setBusy(true);
    setError("");
    try {
      const res = await request();
      if (res.ok) {
        setState((await res.json()) as OwnerVenuePhotos);
        showToast(done);
      } else {
        const message = await failure(res);
        // Show what is really stored before the owner tries again.
        await load();
        setError(message);
      }
    } catch {
      setError(FAILED);
    }
    setDeleting(null);
    setBusy(false);
  }

  function upload(file: File | undefined) {
    if (input.current) input.current.value = "";
    if (!file) return;
    if (file.size > MAX_BYTES) return setError(MESSAGES.file_too_large!);
    void send(async () => {
      const form = new FormData();
      form.append("file", file);
      // No Content-Type here: the browser sets the multipart boundary itself.
      return fetch(`${API_URL}${URL_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await accessToken()}` },
        body: form,
      });
    }, "Photo added.");
  }

  const replace = (next: string[], done: string) =>
    void send(
      () =>
        authorizedFetch(URL_PATH, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ photos: next }),
        }),
      done,
    );

  function move(index: number, to: number, done: string) {
    const next = photos.slice();
    const [url] = next.splice(index, 1);
    next.splice(to, 0, url!);
    replace(next, done);
  }

  return (
    <section className="mt-8 px-4 md:px-6" aria-labelledby="photos-heading">
      <div className="glass-panel rounded-2xl p-5">
        <button
          type="button"
          className="flex w-full items-center justify-between gap-3 text-left"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <h2 id="photos-heading" className="font-[family-name:var(--font-bebas)] text-2xl uppercase tracking-[0.04em] text-white">
            Venue photos
          </h2>
          <span className="text-sm text-zinc-400">
            {photos.length}/{max} · {open ? "Hide" : "Show"}
          </span>
        </button>

        {open ? (
          <div className="mt-4">
            <p className="text-xs text-zinc-500">
              Shown on your card on the venues page. The first photo is the cover. JPEG, PNG or WebP, up to 5 MB each.
            </p>

            {photos.length > 0 ? (
              <ol className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {photos.map((url, i) => (
                  <li key={url}>
                    <div className="relative aspect-video overflow-hidden rounded-xl bg-white/5">
                      {/* A plain img: the file is already resized. */}
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={url} alt={`Venue photo ${i + 1}`} loading="lazy" className="h-full w-full object-cover" />
                      {i === 0 ? (
                        <span className="absolute left-2 top-2 rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#38bdf8]">
                          Cover
                        </span>
                      ) : null}
                    </div>
                    {deleting === url ? (
                      <div className="flex flex-wrap items-center gap-4">
                        <CtaButton
                          type="button"
                          variant="danger"
                          className="min-h-[44px]"
                          disabled={blocked}
                          onClick={() => replace(photos.filter((p) => p !== url), "Photo deleted.")}
                        >
                          Yes, delete
                        </CtaButton>
                        <CtaButton type="button" className="min-h-[44px]" disabled={busy} onClick={() => setDeleting(null)}>
                          Keep
                        </CtaButton>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-4">
                        <CtaButton
                          type="button"
                          className="min-h-[44px]"
                          disabled={blocked || i === 0}
                          onClick={() => move(i, i - 1, "Order saved.")}
                          aria-label={`Move photo ${i + 1} earlier`}
                        >
                          Earlier
                        </CtaButton>
                        <CtaButton
                          type="button"
                          className="min-h-[44px]"
                          disabled={blocked || i === photos.length - 1}
                          onClick={() => move(i, i + 1, "Order saved.")}
                          aria-label={`Move photo ${i + 1} later`}
                        >
                          Later
                        </CtaButton>
                        <CtaButton
                          type="button"
                          className="min-h-[44px]"
                          disabled={blocked || i === 0}
                          onClick={() => move(i, 0, "Cover changed.")}
                        >
                          Make cover
                        </CtaButton>
                        <CtaButton
                          type="button"
                          variant="danger"
                          className="min-h-[44px]"
                          disabled={blocked}
                          onClick={() => setDeleting(url)}
                        >
                          Delete
                        </CtaButton>
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            ) : null}

            <input
              ref={input}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="sr-only"
              aria-label="Choose a venue photo"
              onChange={(e) => upload(e.target.files?.[0])}
            />
            <div className="mt-3">
              <CtaButton
                type="button"
                className="min-h-[44px]"
                disabled={blocked || !state.configured || photos.length >= max}
                onClick={() => input.current?.click()}
              >
                {busy ? "Saving…" : "Add photo"}
              </CtaButton>
            </div>
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="mt-2 text-sm text-red-400">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}
