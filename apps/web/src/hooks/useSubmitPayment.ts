"use client";

import { API_URL, accessToken, authorizedFetch } from "@/lib/apiClient";
import { recoverFromUnauthorized } from "@/lib/session";

import type { ComedianBillView } from "@repo/types";

export type SubmitResult =
  | { success: true }
  /** `stale` means the bill is no longer what the screen shows: re-read it. */
  | { success: false; error: string; stale?: boolean };

interface SubmitInput {
  bill: ComedianBillView;
  files: File[];
  utr: string;
  /** The same key for a retry of the same files and UTR, so it is never counted twice. */
  idempotencyKey: string;
  onProgress: (percent: number) => void;
}

const UPLOAD_TIMEOUT_MS = 120_000;
const MAYBE_SENT = "Press Submit again: the same payment won't be counted twice.";

function messageFor(status: number, code: string, file: number | undefined): { error: string; stale?: boolean } {
  const which = file ? `Screenshot ${file}` : "A screenshot";
  switch (code) {
    case "unsupported_type":
      return { error: `${which} isn't a JPEG, PNG or WebP image.` };
    case "bad_image":
      return { error: `${which} couldn't be read. Take it again or pick another.` };
    case "image_too_large":
      return { error: `${which} has too many pixels. Pick a smaller image.` };
    case "file_too_large":
      return { error: `${which} is larger than 5 MB.` };
    case "bad_files":
      return { error: "Add 1 to 3 screenshots." };
    case "invalid_utr":
      return { error: "The UTR must be exactly 12 digits." };
    case "utr_required":
      return { error: "This venue needs the 12-digit UTR." };
    case "utr_in_use":
      return { error: "That UTR has already been used for another bill at this venue. Check the number." };
    case "daily_limit":
      return { error: "You've reached today's limit for this bill. Try again tomorrow." };
    case "rate_limited":
      return { error: "Too many tries. Please wait an hour and try again." };
    case "state_changed":
    case "submission_pending":
      return { error: "This bill has changed since you opened it. It has been refreshed.", stale: true };
    case "not_found":
      return { error: "This bill is no longer available.", stale: true };
    case "uploads_unavailable":
      return { error: "Uploads aren't available right now. Please try later." };
    default:
      if (status === 413) return { error: "The screenshots are too large to send. Remove one or pick smaller ones." };
      if (status === 401) return { error: "Your session has expired. Please log in again." };
      return { error: `Something went wrong. ${MAYBE_SENT}` };
  }
}

/** Sends the screenshots for one bill. Uses XMLHttpRequest because fetch reports no upload progress. */
export async function submitPayment({ bill, files, utr, idempotencyKey, onProgress }: SubmitInput): Promise<SubmitResult> {
  let token: string;
  try {
    token = await accessToken();
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Please log in again." };
  }

  const form = new FormData();
  form.append("idempotency_key", idempotencyKey);
  form.append("expected_status", bill.status);
  form.append("expected_revision", String(bill.revision));
  if (utr) form.append("utr", utr);
  for (const f of files) form.append("files", f);

  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_URL}/api/me/bills/${encodeURIComponent(bill.id)}/submit`);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 201) return resolve({ success: true });
      if (xhr.status === 401) {
        void recoverFromUnauthorized().then((outcome) =>
          resolve({
            success: false,
            error: outcome === "ended" ? "Your session has expired. Please log in again." : "Couldn't send. Please try again.",
          }),
        );
        return;
      }
      let body: { code?: string; file?: number } = {};
      try {
        body = JSON.parse(xhr.responseText) as typeof body;
      } catch {
        // not JSON (a proxy error page): falls through to the general message
      }
      resolve({ success: false, ...messageFor(xhr.status, body.code ?? "", body.file) });
    };
    const lost = () => resolve({ success: false, error: `Couldn't reach the server. ${MAYBE_SENT}` });
    xhr.onerror = lost;
    xhr.ontimeout = lost;
    xhr.send(form);
  });
}

/** A 60-second link to one of the comedian's own screenshots. */
export async function fetchProofUrl(fileId: string): Promise<string | null> {
  try {
    const res = await authorizedFetch(`/api/billing/files/${encodeURIComponent(fileId)}/url`);
    if (!res.ok) return null;
    const data = (await res.json()) as { url?: string };
    return data.url ?? null;
  } catch {
    return null;
  }
}
