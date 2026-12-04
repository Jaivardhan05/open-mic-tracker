"use client";

import { useState } from "react";

import type { OwnerBillDetail, OwnerSubmissionView, PaymentFileDupFlag } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";
import CopyButton from "@/components/payments/CopyButton";
import MessageThread from "@/components/payments/MessageThread";
import StatusBadge from "@/components/payments/StatusBadge";
import { formatDue } from "@/components/payments/format";
import { acceptPayment, rejectPayment, type DecisionResult } from "@/hooks/useOwnerPayments";

import ProofViewer from "./ProofViewer";
import { SPOT_TYPE_LABELS, formatDay, formatRupees, formatTime } from "./format";
import { ownerBadges, parseRupees } from "./paymentsFormat";

const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";
const INPUT =
  "mt-1 min-h-[44px] w-full rounded-lg border border-white/15 bg-white/[0.04] px-3 text-sm text-white outline-none focus:border-[#38bdf8]/70 disabled:opacity-50";
const WARNING = "rounded-xl border border-amber-400/50 bg-amber-400/10 p-3 text-sm text-amber-100";

// A warning never says which bill, venue or person matched.
const DUPLICATE_TEXT: Record<Exclude<PaymentFileDupFlag, "none">, string> = {
  same_bill_earlier: "One of these exact images was already submitted on this bill.",
  same_venue_other_bill: "One of these exact images was already submitted on another bill.",
  other_venue: "One of these exact images was already submitted on another bill.",
  similar_image: "One of these images looks very similar to one submitted before. Compare the details carefully.",
};

function submittedAt(iso: string): string {
  const time = new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
  return `${formatDue(iso)}, ${time}`;
}

interface PaymentVerifyModalProps {
  detail: OwnerBillDetail;
  /** Re-reads this bill and the list. */
  onRefresh: () => void;
  /** A decision went through; the message is for a toast. */
  onDecided: (message: string) => void;
  onClose: () => void;
}

// One sent bill as its owner sees it. While a payment is waiting, this is where it is checked and
// accepted or rejected. Render this OUTSIDE any glass panel.
export default function PaymentVerifyModal({ detail, onRefresh, onDecided, onClose }: PaymentVerifyModalProps) {
  const { bill, submissions, thread } = detail;
  const waiting = bill.status === "submitted" ? (submissions.find((s) => s.status === "pending") ?? null) : null;
  const earlier = submissions.filter((s) => s.id !== waiting?.id);
  const [busy, setBusy] = useState(false);

  return (
    <ModalShell title={bill.comedian_name} subtitle={bill.bill_number} onClose={onClose} dismissible={!busy} maxWidthClass="max-w-xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-[family-name:var(--font-bebas)] text-3xl tracking-[0.04em] text-white">{formatRupees(bill.amount_due_paise)}</p>
        <div className="flex flex-wrap gap-2">
          {ownerBadges(bill).map((b) => (
            <StatusBadge key={b.text} text={b.text} tone={b.tone} />
          ))}
        </div>
      </div>
      <p className="mt-1 text-xs text-zinc-400">
        {bill.utr_required ? "Sent with the rule: UTR required by you." : "Sent with the rule: UTR optional."}
        {bill.reject_count > 0 ? ` Rejected ${bill.reject_count} time${bill.reject_count === 1 ? "" : "s"} before.` : ""}
      </p>
      {bill.needs_review ? (
        <p className={`mt-3 ${WARNING}`}>A show or spot on this bill changed after it was made. Check the spots below before you decide.</p>
      ) : null}

      <div className="mt-5">
        <p className={LABEL}>Spots</p>
        <ul className="mt-2 grid gap-2">
          {bill.lines.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-200">
              <span>
                {SPOT_TYPE_LABELS[l.spot_type] ?? l.label}, {formatDay(l.show_date)}, {formatTime(l.start_time)} to {formatTime(l.end_time)}
              </span>
              <span className="shrink-0 font-bold text-white">{l.amount_paise === 0 ? "Free" : formatRupees(l.amount_paise)}</span>
            </li>
          ))}
        </ul>
      </div>

      {waiting ? (
        // Keyed by submission, so a newer one starts with an empty form.
        <Decision
          key={waiting.id}
          submission={waiting}
          billId={bill.id}
          revision={bill.revision}
          amountPaise={bill.amount_due_paise}
          comedian={bill.comedian_name}
          busy={busy}
          onBusyChange={setBusy}
          onRefresh={onRefresh}
          onDecided={onDecided}
        />
      ) : null}

      {earlier.length > 0 ? (
        <div className="mt-5">
          <p className={LABEL}>{waiting ? "Earlier attempts" : "Payment attempts"}</p>
          <ul className="mt-2 grid gap-2">
            {earlier.map((s) => (
              <Attempt key={s.id} submission={s} />
            ))}
          </ul>
        </div>
      ) : null}

      <div className="mt-5">
        <p className={LABEL}>Messages</p>
        <div className="mt-2">
          <MessageThread messages={thread} viewer="owner" />
        </div>
      </div>

      <div className="mt-5">
        <CtaButton type="button" onClick={onClose} disabled={busy}>
          Close
        </CtaButton>
      </div>
    </ModalShell>
  );
}

interface DecisionProps {
  submission: OwnerSubmissionView;
  billId: string;
  revision: number;
  amountPaise: number;
  comedian: string;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onRefresh: () => void;
  onDecided: (message: string) => void;
}

function Decision({ submission, billId, revision, amountPaise, comedian, busy, onBusyChange, onRefresh, onDecided }: DecisionProps) {
  const [amount, setAmount] = useState("");
  const [utr, setUtr] = useState("");
  const [checked, setChecked] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");

  const typed = parseRupees(amount);
  const mismatch = amount.trim() !== "" && typed !== amountPaise;
  const utrOk = utr === "" || utr.length === 12;
  const canAccept = typed === amountPaise && utrOk && checked && !busy;
  const reasonLength = reason.trim().length;
  const canReject = reasonLength >= 5 && reasonLength <= 500 && !busy;
  const target = { billId, submissionId: submission.id, revision };

  async function run(action: () => Promise<DecisionResult>, done: string) {
    setError("");
    onBusyChange(true);
    const r = await action();
    onBusyChange(false);
    if (r.success) return onDecided(done);
    setError(r.error);
    if (r.stale) onRefresh();
  }

  return (
    <div className="mt-5 grid gap-4">
      <div>
        <p className={LABEL}>Payment to check</p>
        <p className="mt-1 text-sm text-zinc-300">
          Attempt {submission.attempt_no}, submitted {submittedAt(submission.submitted_at)} (India time).
        </p>
      </div>

      {submission.utr ? (
        <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-zinc-300">
              UTR <span className="font-bold tracking-wider text-white">{submission.utr}</span>
            </p>
            <CopyButton text={submission.utr} label="Copy UTR" />
          </div>
          <p className="mt-1 text-xs text-zinc-400">Search your own statement for this number; a typed number is not proof.</p>
        </div>
      ) : (
        <p className="rounded-xl border-2 border-amber-400 bg-amber-400/15 p-3 text-base font-bold text-amber-100">
          UTR not provided
          <span className="mt-1 block text-xs font-normal">Find this payment in your own bank or UPI app before you accept.</span>
        </p>
      )}

      {submission.duplicate_flag !== "none" ? <p className={WARNING}>{DUPLICATE_TEXT[submission.duplicate_flag]}</p> : null}

      <ProofViewer fileIds={submission.file_ids} />

      <div className="rounded-xl border border-white/10 p-4">
        <p className="text-sm font-semibold text-white">Accepted means you checked this money in your own bank or UPI app.</p>

        <label className="mt-3 block text-xs text-zinc-400">
          Amount received (₹)
          <input className={INPUT} inputMode="decimal" autoComplete="off" value={amount} disabled={busy} onChange={(e) => setAmount(e.target.value)} />
        </label>
        {mismatch ? (
          <p className="mt-1 text-xs text-red-400">
            This is not the bill amount ({formatRupees(amountPaise)}). If you received a different amount, reject and say so.
          </p>
        ) : null}

        <label className="mt-3 block text-xs text-zinc-400">
          UTR from your bank statement (optional)
          <input
            className={INPUT}
            inputMode="numeric"
            autoComplete="off"
            value={utr}
            disabled={busy}
            onChange={(e) => setUtr(e.target.value.replace(/\D/g, "").slice(0, 12))}
          />
        </label>
        {!utrOk ? <p className="mt-1 text-xs text-zinc-500">{utr.length} of 12 digits</p> : null}

        <label className="mt-3 flex min-h-[44px] items-center gap-3 text-sm text-zinc-200">
          <input type="checkbox" className="h-5 w-5 accent-[#38bdf8]" checked={checked} disabled={busy} onChange={(e) => setChecked(e.target.checked)} />
          I have checked this money in my own account.
        </label>

        <div className="mt-4 flex flex-wrap gap-6">
          <CtaButton
            type="button"
            variant="free"
            disabled={!canAccept}
            onClick={() => void run(() => acceptPayment(target, amountPaise, utr), `Payment from ${comedian} accepted.`)}
          >
            {busy && !rejecting ? "Saving…" : "Accept payment"}
          </CtaButton>
          {!rejecting ? (
            <CtaButton type="button" variant="danger" disabled={busy} onClick={() => setRejecting(true)}>
              Reject
            </CtaButton>
          ) : null}
        </div>
      </div>

      {rejecting ? (
        <div className="rounded-xl border border-red-500/40 p-4">
          <label className="block text-sm text-zinc-200">
            Why are you rejecting it? {comedian} will see this.
            <textarea className={`${INPUT} min-h-[96px] py-2`} maxLength={500} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
          </label>
          <p className="mt-1 text-xs text-zinc-500">At least 5 characters. {500 - reason.length} left.</p>
          <div className="mt-4 flex flex-wrap gap-6">
            <CtaButton
              type="button"
              variant="danger"
              disabled={!canReject}
              onClick={() => void run(() => rejectPayment(target, reason.trim()), `Payment from ${comedian} rejected.`)}
            >
              {busy ? "Saving…" : "Reject payment"}
            </CtaButton>
            <CtaButton type="button" disabled={busy} onClick={() => setRejecting(false)}>
              Back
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

const ATTEMPT_TEXT = { pending: "Waiting", accepted: "Accepted", rejected: "Rejected" } as const;

function Attempt({ submission: s }: { submission: OwnerSubmissionView }) {
  const [show, setShow] = useState(false);
  return (
    <li className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-300">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          Attempt {s.attempt_no}, {submittedAt(s.submitted_at)}
        </span>
        <StatusBadge text={ATTEMPT_TEXT[s.status]} tone={s.status === "accepted" ? "green" : s.status === "rejected" ? "red" : "amber"} />
      </div>
      <p className="mt-1 text-xs text-zinc-400">{s.utr ? `UTR given: ${s.utr}` : "No UTR given"}</p>
      {s.status === "accepted" && s.amount_received_paise !== null ? (
        <p className="mt-1 text-xs text-zinc-400">
          You recorded {formatRupees(s.amount_received_paise)} received{s.verified_utr ? `, your UTR ${s.verified_utr}` : ""}.
        </p>
      ) : null}
      {s.status === "rejected" && s.decision_reason ? <p className="mt-1 break-words text-xs text-red-300">Your reason: {s.decision_reason}</p> : null}
      <div>
        <CtaButton type="button" className="min-h-[44px]" onClick={() => setShow((v) => !v)}>
          {show ? "Hide screenshots" : "View screenshots"}
        </CtaButton>
      </div>
      {show ? <ProofViewer fileIds={s.file_ids} /> : null}
    </li>
  );
}
