"use client";

import { useState } from "react";

import type { OwnerBatchView, OwnerSendBillsResult } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";

import type { BillingActionResult } from "@/hooks/useOwnerBilling";

import { formatRupees } from "./format";

interface SendBillsConfirmProps {
  batch: OwnerBatchView;
  dueDays: number;
  onSend: (fingerprint: string, ackReview: boolean) => Promise<BillingActionResult<OwnerSendBillsResult>>;
  onClose: () => void;
}

// The last step: the count and total of what will actually go, then one send. The fingerprint is
// what this screen showed; if anything changed underneath, the server refuses and the owner looks again.
export default function SendBillsConfirm({ batch, dueDays, onSend, onClose }: SendBillsConfirmProps) {
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<OwnerSendBillsResult | null>(null);

  const going = batch.bills.filter((b) => b.active_total_paise > 0 && !b.held_reason);
  const held = batch.bills.filter((b) => b.active_total_paise > 0 && b.held_reason);
  const total = going.reduce((n, b) => n + b.active_total_paise, 0);
  const needsAck = batch.flagged_bills > 0;

  async function handleSend() {
    setError("");
    setBusy(true);
    const r = await onSend(batch.fingerprint, ack);
    setBusy(false);
    if (!r.success) {
      setError(r.error ?? "Couldn't send the bills.");
      // A changed batch, or one that was already sent, is shown fresh behind this window.
      if (r.code === "state_changed" || r.code === "not_found") setAck(false);
      return;
    }
    setResult(r.data ?? null);
  }

  if (result) {
    return (
      <ModalShell title="Bills sent" onClose={onClose}>
        <p className="text-sm text-zinc-300">
          <span className="font-bold text-white">{result.sent}</span> bill{result.sent === 1 ? "" : "s"} sent, {formatRupees(result.total_paise)} in
          total. Each comedian has been notified.
        </p>
        {result.held.length > 0 ? (
          <p className="mt-2 text-sm text-amber-300">
            Held back: {result.held.map((h) => h.comedian_name).join(", ")}. Their spots stay unbilled for your next batch.
          </p>
        ) : null}
        <div className="mt-5">
          <CtaButton type="button" onClick={onClose}>
            Go back
          </CtaButton>
        </div>
      </ModalShell>
    );
  }

  return (
    <ModalShell title="Send bills" onClose={onClose} dismissible={!busy}>
      <p className="text-sm text-zinc-300">
        You are about to send <span className="font-bold text-white">{going.length}</span> bill{going.length === 1 ? "" : "s"} totalling{" "}
        <span className="font-bold text-white">{formatRupees(total)}</span>. Each comedian has {dueDays} days to pay. Once sent, a bill
        can&apos;t be edited here.
      </p>
      {held.length > 0 ? (
        <p className="mt-2 text-sm text-amber-300">
          {held.length} comedian{held.length === 1 ? " is" : "s are"} held back and won&apos;t be billed in this batch:{" "}
          {held.map((b) => b.comedian_name).join(", ")}.
        </p>
      ) : null}
      {needsAck ? (
        <label className="mt-3 flex items-start gap-3 text-sm text-amber-200">
          <input type="checkbox" className="mt-1 h-4 w-4" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I have checked the bills that changed after they were made.</span>
        </label>
      ) : null}
      {error ? <p className="mt-3 text-sm text-red-400">{error}</p> : null}
      <div className="mt-5 flex gap-6">
        <CtaButton type="button" disabled={busy || going.length === 0 || (needsAck && !ack)} onClick={handleSend}>
          {busy ? "Sending…" : "Send bills"}
        </CtaButton>
        <CtaButton type="button" disabled={busy} onClick={onClose}>
          Not yet
        </CtaButton>
      </div>
    </ModalShell>
  );
}
