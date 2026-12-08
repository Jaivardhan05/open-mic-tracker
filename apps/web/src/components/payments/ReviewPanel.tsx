"use client";

import { useState } from "react";

import type { ComedianBillDetail, ComedianBillView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import { useToast } from "@/context/ToastContext";
import { askAdmin, requestReview, type BillActionResult } from "@/hooks/billActions";

const FIELD =
  "mt-1 min-h-[96px] w-full rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 text-sm text-white outline-none focus:border-[#38bdf8]/70 disabled:opacity-50";

interface ReviewPanelProps {
  bill: ComedianBillView;
  review: ComedianBillDetail["review"];
  onBusyChange: (busy: boolean) => void;
  onRefresh: () => void;
}

// The comedian's side of a review: ask the venue to check the bill, and, once those requests are used
// up, ask for the admin.
export default function ReviewPanel({ bill, review, onBusyChange, onRefresh }: ReviewPanelProps) {
  const { showToast } = useToast();
  const [writing, setWriting] = useState(false);
  const [asking, setAsking] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const length = message.trim().length;
  const left = review.rounds_max - review.rounds_used;

  async function run(action: () => Promise<BillActionResult>, done: string) {
    setError("");
    setBusy(true);
    onBusyChange(true);
    const r = await action();
    setBusy(false);
    onBusyChange(false);
    if (r.success) {
      setWriting(false);
      setAsking(false);
      setMessage("");
      showToast(done);
      return onRefresh();
    }
    setError(r.error);
    if (r.stale) onRefresh();
  }

  const waiting = bill.status === "review_requested";
  if (!waiting && !bill.with_admin && !review.can_request && !review.can_ask_admin) return null;

  return (
    <div className="mt-5 grid gap-3">
      {waiting ? (
        <p className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-300">
          Waiting for the venue&apos;s reply. You can submit your payment once they answer.
        </p>
      ) : null}
      {bill.with_admin ? (
        <p className="rounded-xl border border-amber-400/50 bg-amber-400/10 p-3 text-sm text-amber-100">
          You asked for the admin to look at this bill.
        </p>
      ) : null}

      {review.can_request && !writing ? (
        <div>
          <CtaButton type="button" className="min-h-[44px]" onClick={() => setWriting(true)}>
            Ask the venue to check this bill
          </CtaButton>
        </div>
      ) : null}
      {review.can_request && writing ? (
        <div className="rounded-xl border border-white/10 p-4">
          <label className="block text-sm text-zinc-200">
            What should the venue check? They will see this.
            <textarea className={FIELD} maxLength={1000} value={message} disabled={busy} onChange={(e) => setMessage(e.target.value)} />
          </label>
          <p className="mt-1 text-xs text-zinc-500">
            At least 20 characters ({length} so far). You have {left} review request{left === 1 ? "" : "s"} left on this bill. You can&apos;t
            submit payment while the venue is checking.
          </p>
          <div className="mt-3 flex flex-wrap gap-6">
            <CtaButton type="button" disabled={busy || length < 20} onClick={() => void run(() => requestReview(bill, message.trim()), "Sent to the venue.")}>
              {busy ? "Sending…" : "Send request"}
            </CtaButton>
            <CtaButton type="button" disabled={busy} onClick={() => setWriting(false)}>
              Not now
            </CtaButton>
          </div>
        </div>
      ) : null}

      {review.can_ask_admin && !asking ? (
        <div>
          <CtaButton type="button" className="min-h-[44px]" onClick={() => setAsking(true)}>
            Ask admin to look
          </CtaButton>
        </div>
      ) : null}
      {review.can_ask_admin && asking ? (
        <div className="rounded-xl border border-amber-400/40 p-4">
          <p className="text-sm text-zinc-200">
            This records a request for the admin and tells the venue. While this bill is open, this venue can&apos;t send you new bills. You
            can do this once.
          </p>
          <div className="mt-3 flex flex-wrap gap-6">
            <CtaButton type="button" disabled={busy} onClick={() => void run(() => askAdmin(bill), "Sent to the admin.")}>
              {busy ? "Saving…" : "Record request"}
            </CtaButton>
            <CtaButton type="button" disabled={busy} onClick={() => setAsking(false)}>
              Not now
            </CtaButton>
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      ) : null}
    </div>
  );
}
