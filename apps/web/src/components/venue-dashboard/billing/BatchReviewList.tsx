"use client";

import type { OwnerBatchView } from "@repo/types";

import CtaButton from "@/components/CtaButton";

import { formatRange, formatRupees } from "./format";

interface BatchReviewListProps {
  batch: OwnerBatchView;
  payeeSet: boolean;
  onOpenBill: (billId: string) => void;
  /** Opens the discard confirm (rendered by BillingSection, outside this panel). */
  onDiscard: () => void;
  onSend: () => void;
}

// One row per comedian with the bill total, the dates it covers, any flag and any held reason.
// Discard opens a plain confirm (no typed word), kept outside this panel's glass styling.
export default function BatchReviewList({ batch, payeeSet, onOpenBill, onDiscard, onSend }: BatchReviewListProps) {
  const sendable = batch.bills.filter((b) => b.active_total_paise > 0 && !b.held_reason);

  return (
    <div>
      <p className="text-sm text-zinc-400">
        Covers <span className="text-white">{formatRange(batch.covers_from, batch.covers_to)}</span>. Open a comedian to check each
        spot or cancel a fee. Nothing is sent until you send.
      </p>

      {batch.flagged_bills > 0 ? (
        <p className="mt-3 rounded-xl border border-amber-400/40 bg-amber-400/10 p-3 text-sm text-amber-200">
          {batch.flagged_bills} bill{batch.flagged_bills === 1 ? "" : "s"} changed after {batch.flagged_bills === 1 ? "it was" : "they were"} made
          (a show moved or a spot changed). Check {batch.flagged_bills === 1 ? "it" : "them"} before sending.
        </p>
      ) : null}

      <ul className="mt-4 grid gap-2">
        {batch.bills.map((b) => (
          <li key={b.id}>
            <button
              type="button"
              onClick={() => onOpenBill(b.id)}
              className="flex w-full items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-3 text-left transition-colors hover:border-white/25"
            >
              <span className="min-w-0">
                <span className="block truncate font-bold text-white">{b.comedian_name}</span>
                <span className="block text-xs text-zinc-500">
                  {b.lines.filter((l) => l.active).length} spot{b.lines.filter((l) => l.active).length === 1 ? "" : "s"}
                  {b.covers_from ? `, ${formatRange(b.covers_from, b.covers_to)}` : ""}
                </span>
                {b.needs_review ? <span className="mt-1 block text-xs text-amber-300">Changed since it was made: check it</span> : null}
                {b.held_reason ? (
                  <span className="mt-1 block text-xs text-amber-300">
                    Will be held:{" "}
                    {b.held_reason === "escalated" ? "an earlier bill is with the admin" : "too many open bills for this comedian"}
                  </span>
                ) : null}
                {b.active_total_paise === 0 ? (
                  <span className="mt-1 block text-xs text-zinc-500">Nothing left to bill, so no bill will be sent</span>
                ) : null}
              </span>
              <span className="shrink-0 font-[family-name:var(--font-bebas)] text-xl tracking-[0.04em] text-white">
                {formatRupees(b.active_total_paise)}
              </span>
            </button>
          </li>
        ))}
      </ul>

      {!payeeSet ? <p className="mt-3 text-sm text-amber-300">Add the UPI ID comedians should pay (in Payment settings below) before you send.</p> : null}
      <div className="mt-4 flex flex-wrap items-center gap-6">
        <CtaButton type="button" disabled={!payeeSet || sendable.length === 0} onClick={onSend}>
          Send bills
        </CtaButton>
        <CtaButton type="button" variant="danger" onClick={onDiscard}>
          Discard and choose again
        </CtaButton>
      </div>

    </div>
  );
}
