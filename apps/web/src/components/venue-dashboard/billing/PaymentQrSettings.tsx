"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { OwnerPaymentQr } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import { API_URL, accessToken, authorizedFetch } from "@/lib/apiClient";

import { billingErrorMessage } from "./format";

const URL_PATH = "/api/owner/billing/qr";
const MAX_BYTES = 5 * 1024 * 1024;
const HEADING = "font-[family-name:var(--font-bebas)] text-xl uppercase tracking-[0.05em] text-white";

async function failure(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { code?: string } | null;
  return billingErrorMessage(body?.code);
}

// The owner's payment QR: choose an image, look at it, then confirm. The server reads the code and
// refuses one that does not pay the saved UPI ID. With no saved UPI ID (null: none yet, or it is
// being changed) the section shows with its buttons inactive.
export default function PaymentQrSettings({ upiId, onSaved }: { upiId: string | null; onSaved: (message: string) => void }) {
  const [state, setState] = useState<OwnerPaymentQr | null>(null);
  const [picked, setPicked] = useState<{ file: File; preview: string } | null>(null);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await authorizedFetch(URL_PATH);
      if (!res.ok) return setError(await failure(res));
      setState((await res.json()) as OwnerPaymentQr);
    } catch {
      setError(billingErrorMessage(undefined));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const preview = picked?.preview;
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview]);

  function clear() {
    setPicked(null);
    if (input.current) input.current.value = "";
  }

  function choose(file: File | undefined) {
    setError("");
    if (!file) return;
    if (file.size > MAX_BYTES) {
      clear();
      return setError(billingErrorMessage("file_too_large"));
    }
    setRemoving(false);
    setPicked({ file, preview: URL.createObjectURL(file) });
  }

  async function send(init: () => Promise<Response>, done: string) {
    setBusy(true);
    setError("");
    try {
      const res = await init();
      if (!res.ok) {
        setError(await failure(res));
      } else {
        clear();
        setRemoving(false);
        await load();
        onSaved(done);
      }
    } catch {
      setError(billingErrorMessage(undefined));
    }
    setBusy(false);
  }

  const upload = () =>
    send(async () => {
      const form = new FormData();
      form.append("confirmed", "true");
      form.append("file", picked!.file);
      // No Content-Type here: the browser sets the multipart boundary itself.
      return fetch(`${API_URL}${URL_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await accessToken()}` },
        body: form,
      });
    }, "Payment QR saved.");

  const remove = () => send(() => authorizedFetch(URL_PATH, { method: "DELETE" }), "Payment QR removed.");

  if (state && !state.configured) return null;

  const locked = upiId === null;
  // A choice or a removal left open when the details were opened for editing is not offered.
  const chosen = locked ? null : picked;

  return (
    <div>
      <h3 className={HEADING}>Payment QR (optional)</h3>
      <p className="mt-1 text-xs text-zinc-500">
        Comedians can scan it instead of typing your UPI ID. It appears on bills you send from now on.
      </p>

      {state?.qr?.url && !chosen ? (
        // A short-lived signed link, so next/image is not used.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={state.qr.url} alt="Your payment QR" className="mt-3 w-48 rounded-xl bg-white p-2" />
      ) : null}

      {chosen ? (
        <div className="mt-3 grid gap-3 md:max-w-md">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={chosen.preview} alt="The image you chose" className="w-48 rounded-xl bg-white p-2" />
          <p className="text-sm text-zinc-300">
            Check that this is your own QR for <span className="font-bold text-white">{upiId}</span>: payments go straight to it.
          </p>
          <div className="flex gap-4">
            <CtaButton type="button" className="min-h-[44px]" disabled={busy} onClick={() => void upload()}>
              {busy ? "Checking…" : "Yes, use this QR"}
            </CtaButton>
            <CtaButton type="button" className="min-h-[44px]" disabled={busy} onClick={clear}>
              Cancel
            </CtaButton>
          </div>
        </div>
      ) : null}

      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="sr-only"
        aria-label="Choose a payment QR image"
        onChange={(e) => choose(e.target.files?.[0])}
      />
      {state && !chosen ? (
        <div className="mt-2 flex flex-wrap gap-4">
          <CtaButton type="button" className="min-h-[44px]" disabled={busy || locked} onClick={() => input.current?.click()}>
            {state.qr ? "Replace QR" : "Upload QR"}
          </CtaButton>
          {state.qr && !removing ? (
            <CtaButton type="button" className="min-h-[44px]" disabled={busy || locked} onClick={() => setRemoving(true)}>
              Remove QR
            </CtaButton>
          ) : null}
        </div>
      ) : null}
      {removing && !locked ? (
        <div className="mt-2">
          <p className="text-sm text-zinc-300">Bills already sent keep showing it. New bills will show only your UPI ID.</p>
          <div className="flex gap-4">
            <CtaButton type="button" variant="danger" className="min-h-[44px]" disabled={busy} onClick={() => void remove()}>
              {busy ? "Removing…" : "Yes, remove it"}
            </CtaButton>
            <CtaButton type="button" className="min-h-[44px]" disabled={busy} onClick={() => setRemoving(false)}>
              Keep it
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
  );
}
