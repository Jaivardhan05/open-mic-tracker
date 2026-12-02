"use client";

import { useState } from "react";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";

interface DiscardBatchConfirmProps {
  /** Spots that go back to the pool. */
  spots: number;
  onConfirm: () => Promise<{ success: boolean; error?: string }>;
  onClose: () => void;
}

// A plain confirm (no typed word). Rendered by BillingSection OUTSIDE the glass panel: the panel's
// backdrop-filter would otherwise become the containing block of this fixed overlay and clip it.
export default function DiscardBatchConfirm({ spots, onConfirm, onClose }: DiscardBatchConfirmProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleDiscard() {
    setError("");
    setBusy(true);
    const r = await onConfirm();
    setBusy(false);
    if (!r.success) {
      setError(r.error ?? "Couldn't discard.");
      return;
    }
    onClose();
  }

  return (
    <ModalShell title="Discard these bills?" onClose={onClose} dismissible={!busy}>
      <p className="text-sm text-zinc-300">
        The draft bills are removed. The <span className="font-bold text-white">{spots}</span> spot{spots === 1 ? "" : "s"} in them go
        back to the pool, so you can choose again. Fees you cancelled stay cancelled.
      </p>
      {error ? <p className="mt-2 text-sm text-red-400">{error}</p> : null}
      <div className="mt-5 flex gap-6">
        <CtaButton type="button" variant="danger" disabled={busy} onClick={handleDiscard}>
          {busy ? "Discarding…" : "Discard"}
        </CtaButton>
        <CtaButton type="button" disabled={busy} onClick={onClose}>
          Keep them
        </CtaButton>
      </div>
    </ModalShell>
  );
}
