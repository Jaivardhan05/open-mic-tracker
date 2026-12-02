"use client";

import { useState } from "react";

import type { BillLineOwnerCancelCategory, OwnerBillLineView, OwnerDraftBillView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";

import type { BillingActionResult } from "@/hooks/useOwnerBilling";

import {
  CANCEL_CATEGORY_LABELS,
  SPOT_TYPE_LABELS,
  formatDay,
  formatRupees,
  formatTime,
} from "./format";

interface ComedianBillModalProps {
  /** Always the live copy from the open batch, so it refreshes after each action. */
  bill: OwnerDraftBillView;
  onCancelLine: (lineId: string, category: BillLineOwnerCancelCategory, note: string, confirm: string) => Promise<BillingActionResult>;
  onRestoreLine: (lineId: string) => Promise<BillingActionResult>;
  onClose: () => void;
}

const FIELD =
  "min-h-[44px] w-full rounded-xl border border-white/15 bg-zinc-900/80 px-3 text-sm text-white outline-none focus:border-[#38bdf8]";
const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";

function lineTitle(l: OwnerBillLineView): string {
  return `${SPOT_TYPE_LABELS[l.spot_type] ?? l.label}, ${formatDay(l.show_date)}, ${formatTime(l.start_time)} to ${formatTime(l.end_time)}`;
}

function removedLabel(l: OwnerBillLineView): string {
  switch (l.removed_category) {
    case "source_cancelled":
      return "Removed automatically: the spot or show was cancelled";
    case "source_changed":
      return "Removed automatically: the spot changed";
    case "batch_discarded":
      return "Returned to the pool";
    case "superseded":
      return "Replaced";
    case null:
      return "Removed";
    default:
      return `You cancelled this fee: ${l.removed_reason ?? CANCEL_CATEGORY_LABELS[l.removed_category as BillLineOwnerCancelCategory] ?? ""}`;
  }
}

const OWNER_CATEGORIES = new Set(["paid_earlier", "negotiated", "no_show_waived", "show_not_held", "price_error", "other"]);

// One comedian's draft: every spot with its amount, "Cancel this fee" (category and note, then a
// pop-up where the word "cancel" must be typed) and "Restore fee" (one click). Fees the system
// removed on its own are listed apart, with the reason.
export default function ComedianBillModal({ bill, onCancelLine, onRestoreLine, onClose }: ComedianBillModalProps) {
  const [cancelling, setCancelling] = useState<OwnerBillLineView | null>(null);
  const [category, setCategory] = useState<BillLineOwnerCancelCategory>("negotiated");
  const [note, setNote] = useState("");
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const active = bill.lines.filter((l) => l.active);
  const ownerCancelled = bill.lines.filter((l) => !l.active && l.removed_category && OWNER_CATEGORIES.has(l.removed_category));
  const systemRemoved = bill.lines.filter((l) => !l.active && !(l.removed_category && OWNER_CATEGORIES.has(l.removed_category)));

  const noteOk = category !== "other" || note.trim().length >= 3;
  const typedOk = typed.trim().toLowerCase() === "cancel";

  function startCancel(l: OwnerBillLineView) {
    setCancelling(l);
    setCategory("negotiated");
    setNote("");
    setTyped("");
    setTyping(false);
    setError("");
  }

  function stopCancel() {
    setCancelling(null);
    setTyping(false);
    setTyped("");
    setError("");
  }

  async function handleConfirmCancel() {
    if (!cancelling) return;
    setError("");
    setBusy(true);
    const r = await onCancelLine(cancelling.id, category, note.trim(), typed);
    setBusy(false);
    if (!r.success) {
      setError(r.error ?? "Couldn't cancel the fee.");
      return;
    }
    stopCancel();
  }

  async function handleRestore(l: OwnerBillLineView) {
    setError("");
    setBusy(true);
    const r = await onRestoreLine(l.id);
    setBusy(false);
    if (!r.success) setError(r.error ?? "Couldn't restore the fee.");
  }

  return (
    <>
      <ModalShell
        title={bill.comedian_name}
        subtitle={`Bill total ${formatRupees(bill.active_total_paise)}`}
        onClose={onClose}
        dismissible={!busy && !cancelling}
        maxWidthClass="max-w-xl"
      >
        {bill.needs_review ? (
          <p className="mb-3 rounded-xl border border-amber-400/40 bg-amber-400/10 p-3 text-sm text-amber-200">
            Something changed after this bill was made. Check the spots below. You will be asked to confirm before sending.
          </p>
        ) : null}

        <ul className="grid gap-2">
          {active.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <span className="min-w-0 text-sm text-zinc-200">
                {lineTitle(l)}
                {l.flagged ? <span className="block text-xs text-amber-300">Changed since it was made</span> : null}
              </span>
              <span className="flex shrink-0 items-center gap-3">
                <span className="font-bold text-white">{l.amount_paise === 0 ? "Free" : formatRupees(l.amount_paise)}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => startCancel(l)}
                  className="min-h-[44px] text-sm text-red-300 underline-offset-2 hover:underline"
                >
                  Cancel this fee
                </button>
              </span>
            </li>
          ))}
          {active.length === 0 ? <li className="text-sm text-zinc-500">No fees left on this bill, so it won&apos;t be sent.</li> : null}
        </ul>

        {ownerCancelled.length > 0 ? (
          <div className="mt-5">
            <p className={LABEL}>Fees you cancelled</p>
            <ul className="mt-2 grid gap-2">
              {ownerCancelled.map((l) => (
                <li key={l.id} className="flex items-center justify-between gap-3 rounded-xl border border-white/10 p-3">
                  <span className="min-w-0 text-sm text-zinc-400">
                    {lineTitle(l)}
                    <span className="block text-xs text-zinc-500">{removedLabel(l)}</span>
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRestore(l)}
                    className="min-h-[44px] shrink-0 text-sm text-[#38bdf8] underline-offset-2 hover:underline"
                  >
                    Restore fee
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {systemRemoved.length > 0 ? (
          <div className="mt-5">
            <p className={LABEL}>Removed automatically</p>
            <ul className="mt-2 grid gap-2">
              {systemRemoved.map((l) => (
                <li key={l.id} className="rounded-xl border border-white/10 p-3 text-sm text-zinc-400">
                  {lineTitle(l)}
                  <span className="block text-xs text-zinc-500">{removedLabel(l)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {error && !cancelling ? <p className="mt-3 text-sm text-red-400">{error}</p> : null}

        <div className="mt-5">
          <CtaButton type="button" disabled={busy} onClick={onClose}>
            Done
          </CtaButton>
        </div>
      </ModalShell>

      {cancelling && !typing ? (
        <ModalShell title="Cancel this fee" subtitle={lineTitle(cancelling)} onClose={stopCancel} dismissible={!busy}>
          <p className="text-sm text-zinc-300">
            The comedian won&apos;t be billed <span className="font-bold text-white">{formatRupees(cancelling.amount_paise)}</span> for this
            spot, and it won&apos;t come back in a later batch.
          </p>
          <label className="mt-4 flex flex-col gap-1.5">
            <span className={LABEL}>Why</span>
            <select className={FIELD} value={category} onChange={(e) => setCategory(e.target.value as BillLineOwnerCancelCategory)}>
              {(Object.keys(CANCEL_CATEGORY_LABELS) as BillLineOwnerCancelCategory[]).map((c) => (
                <option key={c} value={c}>
                  {CANCEL_CATEGORY_LABELS[c]}
                </option>
              ))}
            </select>
          </label>
          <label className="mt-3 flex flex-col gap-1.5">
            <span className={LABEL}>Note {category === "other" ? "(required)" : "(optional)"}</span>
            <input className={FIELD} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
          </label>
          <div className="mt-5 flex gap-6">
            <CtaButton type="button" variant="danger" disabled={!noteOk} onClick={() => setTyping(true)}>
              Continue
            </CtaButton>
            <CtaButton type="button" onClick={stopCancel}>
              Keep this fee
            </CtaButton>
          </div>
        </ModalShell>
      ) : null}

      {cancelling && typing ? (
        <ModalShell title="Type cancel to confirm" onClose={() => setTyping(false)} dismissible={!busy}>
          <p className="text-sm text-zinc-300">
            To cancel the fee for {lineTitle(cancelling)}, type the word <span className="font-bold text-white">cancel</span> below.
          </p>
          <input
            className={`${FIELD} mt-3`}
            value={typed}
            autoFocus
            autoComplete="off"
            aria-label="Type the word cancel"
            onChange={(e) => setTyped(e.target.value)}
          />
          {error ? <p className="mt-2 text-sm text-red-400">{error}</p> : null}
          <div className="mt-5 flex gap-6">
            <CtaButton type="button" variant="danger" disabled={!typedOk || busy} onClick={handleConfirmCancel}>
              {busy ? "Cancelling…" : "Cancel this fee"}
            </CtaButton>
            <CtaButton type="button" disabled={busy} onClick={() => setTyping(false)}>
              Go back
            </CtaButton>
          </div>
        </ModalShell>
      ) : null}
    </>
  );
}
