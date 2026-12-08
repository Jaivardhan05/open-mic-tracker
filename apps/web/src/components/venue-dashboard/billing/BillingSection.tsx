"use client";

import { useState } from "react";

import type { OwnerBatchView } from "@repo/types";

import DuesManager from "@/components/payments/DuesManager";
import { useToast } from "@/context/ToastContext";
import { OWNER_DUES } from "@/hooks/useDues";
import { useOwnerBilling } from "@/hooks/useOwnerBilling";

import BatchReviewList from "./BatchReviewList";
import BillingSettingsCard from "./BillingSettingsCard";
import ComedianBillModal from "./ComedianBillModal";
import CoveragePicker from "./CoveragePicker";
import DiscardBatchConfirm from "./DiscardBatchConfirm";
import SendBillsConfirm from "./SendBillsConfirm";
import { formatDay, inactiveMessage } from "./format";

// The owner's billing area: the unbilled banner, then either the coverage picker (no open batch)
// or the review list (open batch), then the payment settings. Collapsed by default so it does not
// push the shows list down. Billing off for the venue shows one plain message and nothing else.
export default function BillingSection() {
  const billing = useOwnerBilling();
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [billId, setBillId] = useState<string | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  // Kept so the "Bills sent" result stays on screen after the batch has left the open state.
  const [sendSnapshot, setSendSnapshot] = useState<OwnerBatchView | null>(null);

  const { settings, summary, previews, batchState, isLoading } = billing;

  // No venue (or an account state the owner cannot fix here): stay out of the way.
  if (isLoading || !settings) return null;

  const active = settings.active;
  const batch = batchState?.batch ?? null;
  const bill = batch?.bills.find((b) => b.id === billId) ?? null;
  const modalBatch = batch ?? sendSnapshot;

  const waiting =
    active && !batch && summary?.spots && summary.spots > 0
      ? `${summary.spots} spot${summary.spots === 1 ? "" : "s"} from ${summary.comedians} comedian${summary.comedians === 1 ? "" : "s"} ${
          summary.spots === 1 ? "is" : "are"
        } waiting to be billed${summary.oldest_show_date ? `, the oldest from ${formatDay(summary.oldest_show_date)}` : ""}.`
      : null;

  return (
    <section className="mt-8 px-4 md:px-6" aria-labelledby="billing-heading">
      <div className="glass-panel rounded-2xl p-5">
        <button
          type="button"
          className="flex w-full items-center justify-between gap-3 text-left"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <h2 id="billing-heading" className="font-[family-name:var(--font-bebas)] text-2xl uppercase tracking-[0.04em] text-white">
            Billing
          </h2>
          <span className="text-sm text-zinc-400">
            {batch ? "Bills waiting for your review" : waiting ? "Spots waiting to be billed" : open ? "Hide" : "Show"}
          </span>
        </button>

        {waiting && !open ? <p className="mt-2 text-sm text-amber-300">{waiting}</p> : null}

        {open ? (
          <div className="mt-4 grid gap-6">
            {!active ? (
              <p className="text-sm text-zinc-400">{inactiveMessage(settings.reason)}</p>
            ) : (
              <>
                {waiting ? <p className="text-sm text-amber-300">{waiting}</p> : null}
                {batch ? (
                  <BatchReviewList
                    batch={batch}
                    payeeSet={settings.payee_upi_id !== null}
                    onOpenBill={setBillId}
                    onDiscard={() => setDiscardOpen(true)}
                    onSend={() => {
                      setSendSnapshot(batch);
                      setSendOpen(true);
                    }}
                  />
                ) : (
                  <CoveragePicker
                    summary={summary}
                    previews={previews}
                    onPreviewRange={billing.previewRange}
                    onOpen={billing.openBatch}
                  />
                )}
              </>
            )}

            {active ? (
              <div className="border-t border-white/10 pt-5">
                <p className="font-[family-name:var(--font-bebas)] text-sm uppercase tracking-[0.12em] text-zinc-500">Overdue bills</p>
                <div className="mt-3">
                  <DuesManager base={OWNER_DUES} />
                </div>
              </div>
            ) : null}

            <div className="border-t border-white/10 pt-5">
              <p className="font-[family-name:var(--font-bebas)] text-sm uppercase tracking-[0.12em] text-zinc-500">Payment settings</p>
              <div className="mt-3">
                <BillingSettingsCard
                  settings={settings}
                  onSavePayee={billing.savePayee}
                  onSaveUtr={billing.saveUtrRequired}
                  onSaveDueDays={billing.saveDueDays}
                  onSaved={showToast}
                />
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {bill ? (
        <ComedianBillModal
          bill={bill}
          onCancelLine={billing.cancelLine}
          onRestoreLine={billing.restoreLine}
          onClose={() => setBillId(null)}
        />
      ) : null}

      {discardOpen && batch ? (
        <DiscardBatchConfirm
          spots={batch.active_spots}
          onConfirm={async () => {
            const r = await billing.discardBatch(batch.id);
            if (r.success) showToast("Batch discarded. The spots are back in the pool.");
            return r;
          }}
          onClose={() => setDiscardOpen(false)}
        />
      ) : null}

      {sendOpen && modalBatch ? (
        <SendBillsConfirm
          batch={modalBatch}
          dueDays={settings.due_days}
          onSend={(fingerprint, ack) => billing.sendBills(modalBatch.id, fingerprint, ack)}
          onClose={() => {
            setSendOpen(false);
            setSendSnapshot(null);
          }}
        />
      ) : null}
    </section>
  );
}
