"use client";

import { useEffect, useRef, useState } from "react";

import type { ComedianBillView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import { useToast } from "@/context/ToastContext";
import { submitPayment } from "@/hooks/useSubmitPayment";
import { shrinkImage } from "@/lib/shrinkImage";

import { formatRupees } from "./format";

const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
// Three of these, plus the form fields, stay under the host's 4.5 MB for one request.
const SEND_BYTES = 1.35 * 1024 * 1024;
const TYPES = ["image/jpeg", "image/png", "image/webp"];
const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";

interface Picked {
  id: string;
  file: File;
  preview: string;
}

/** A random UUID. Not crypto.randomUUID, which is missing on a phone opening the dev server over plain http. */
function newKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

interface SubmitPaymentFormProps {
  bill: ComedianBillView;
  onBusyChange: (busy: boolean) => void;
  /** Called after a successful submission, or when the bill turned out to have changed. */
  onRefresh: () => void;
}

// Proof of payment for one bill: up to 3 screenshots and the UTR (compulsory only if the bill says
// so). The server checks every rule again; the checks here only save a round trip.
export default function SubmitPaymentForm({ bill, onBusyChange, onRefresh }: SubmitPaymentFormProps) {
  const { showToast } = useToast();
  const [picked, setPicked] = useState<Picked[]>([]);
  const [utr, setUtr] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const keyRef = useRef<string | null>(null);
  const pickedRef = useRef<Picked[]>([]);
  pickedRef.current = picked;

  // Free the preview images when the form goes away.
  useEffect(() => () => pickedRef.current.forEach((p) => URL.revokeObjectURL(p.preview)), []);

  // A different set of files or UTR is a different submission.
  function changed() {
    keyRef.current = null;
    setError("");
  }

  function addFiles(list: FileList | null) {
    if (!list) return;
    changed();
    const next = [...picked];
    let problem = "";
    for (const file of Array.from(list)) {
      if (next.length >= MAX_FILES) problem = `You can add up to ${MAX_FILES} screenshots.`;
      else if (!TYPES.includes(file.type)) problem = "Only JPEG, PNG or WebP images can be added.";
      else if (file.size > MAX_BYTES) problem = "Each screenshot must be 5 MB or smaller.";
      else next.push({ id: newKey(), file, preview: URL.createObjectURL(file) });
    }
    setPicked(next);
    setError(problem);
  }

  function remove(id: string) {
    changed();
    setPicked((prev) => {
      prev.filter((p) => p.id === id).forEach((p) => URL.revokeObjectURL(p.preview));
      return prev.filter((p) => p.id !== id);
    });
  }

  const utrComplete = utr.length === 12;
  const utrOk = utrComplete || (utr === "" && !bill.utr_required);
  const ready = picked.length > 0 && utrOk && !busy;

  async function handleSubmit() {
    if (!ready) return;
    setError("");
    setProgress(0);
    setBusy(true);
    onBusyChange(true);
    keyRef.current ??= newKey();
    // One at a time: decoding several large photos together can run a phone out of memory.
    const files: File[] = [];
    for (const p of picked) files.push(await shrinkImage(p.file, SEND_BYTES));
    const result = await submitPayment({ bill, files, utr, idempotencyKey: keyRef.current, onProgress: setProgress });
    setBusy(false);
    onBusyChange(false);
    if (result.success) {
      showToast("Payment submitted. Waiting for the venue to check it.");
      onRefresh();
      return;
    }
    setError(result.error);
    if (result.stale) onRefresh();
  }

  return (
    <div className="mt-5">
      <p className={LABEL}>Submit your payment</p>
      <p className="mt-2 text-xs text-zinc-400">
        Pay {formatRupees(bill.amount_due_paise)} to the UPI ID above, then add screenshots of the payment. The venue checks it before the
        bill is marked paid.
      </p>

      {picked.length > 0 ? (
        <ul className="mt-3 flex flex-wrap gap-3">
          {picked.map((p, i) => (
            <li key={p.id} className="w-24">
              {/* eslint-disable-next-line @next/next/no-img-element -- a local preview of a file not yet uploaded */}
              <img src={p.preview} alt={`Screenshot ${i + 1}`} className="h-32 w-24 rounded-xl border border-white/10 object-cover" />
              <div className="flex justify-center">
                <CtaButton type="button" variant="danger" className="min-h-[44px]" disabled={busy} onClick={() => remove(p.id)}>
                  Remove
                </CtaButton>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {picked.length < MAX_FILES ? (
        <label
          className={`mt-3 flex min-h-[44px] cursor-pointer items-center justify-center rounded-xl border border-dashed border-white/20 px-3 text-sm text-[#38bdf8] focus-within:border-[#38bdf8] ${busy ? "pointer-events-none opacity-40" : ""}`}
        >
          {picked.length === 0 ? "Add screenshots (up to 3)" : "Add another screenshot"}
          <input
            type="file"
            accept={TYPES.join(",")}
            multiple
            disabled={busy}
            className="sr-only"
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = "";
            }}
          />
        </label>
      ) : null}

      <label className="mt-4 block">
        <span className="text-sm text-zinc-300">
          {bill.utr_required ? "Payment UTR (required by this venue)" : "Payment UTR (optional, but helps your payment get verified faster)"}
        </span>
        <input
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={utr}
          disabled={busy}
          onChange={(e) => {
            changed();
            setUtr(e.target.value.replace(/\D/g, "").slice(0, 12));
          }}
          placeholder="12-digit UPI reference"
          className="mt-1 min-h-[44px] w-full rounded-xl border border-white/15 bg-zinc-900/80 px-3 text-sm text-white outline-none focus:border-[#38bdf8]"
        />
      </label>
      <p className="mt-1 text-xs text-zinc-500">
        {utr !== "" && !utrComplete ? `${utr.length} of 12 digits` : "Your UPI app shows it in the payment's details."}
      </p>

      {busy ? (
        <div className="mt-3" role="status">
          <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
            <div className="h-full bg-[#38bdf8] transition-[width]" style={{ width: `${progress}%` }} />
          </div>
          <p className="mt-1 text-xs text-zinc-400">{progress < 100 ? `Uploading… ${progress}%` : "Checking your screenshots…"}</p>
        </div>
      ) : null}
      {error ? (
        <p className="mt-2 text-sm text-red-400" role="alert">
          {error}
        </p>
      ) : null}

      <div className="mt-4">
        <CtaButton type="button" disabled={!ready} onClick={handleSubmit} className={ready ? "" : "opacity-40"}>
          {busy ? "Submitting…" : "Submit payment"}
        </CtaButton>
      </div>
    </div>
  );
}
