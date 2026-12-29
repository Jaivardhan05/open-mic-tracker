"use client";

import { useState } from "react";

import type {
  BillRevisionChange,
  ComedianBillDetail,
  ComedianBillMessageView,
  ComedianBillView,
  ComedianSubmissionView,
} from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";

import BillLines from "./BillLines";
import CopyButton from "./CopyButton";
import PaymentQr from "./PaymentQr";
import MessageThread from "./MessageThread";
import ReviewPanel from "./ReviewPanel";
import RevisionChanges from "./RevisionChanges";
import StatusBadge from "./StatusBadge";
import SubmissionHistory from "./SubmissionHistory";
import SubmitPaymentForm from "./SubmitPaymentForm";
import {
  dueBadge,
  formatDue,
  formatRupees,
  isSettled,
  revisionLabel,
  statusLabel,
} from "./format";

interface BillDetailSheetProps {
  bill: ComedianBillView;
  thread: ComedianBillMessageView[];
  submissions?: ComedianSubmissionView[];
  changes?: BillRevisionChange[];
  review?: ComedianBillDetail["review"];
  /** Re-reads the bill. Without it the sheet is read-only (the design preview). */
  onRefresh?: () => void;
  onClose: () => void;
}

const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";

// Everything about one bill: the spots, who to pay, the form to submit proof of payment (while the
// bill needs it), asking the venue to check it, what changed, what was already submitted, and the
// messages.
// Render this OUTSIDE any glass panel (a fixed overlay inside one is clipped by its backdrop-filter).
export default function BillDetailSheet({ bill, thread, submissions = [], changes = [], review, onRefresh, onClose }: BillDetailSheetProps) {
  const [busy, setBusy] = useState(false);
  const badge = dueBadge(bill);
  const settled = isSettled(bill);
  const rev = revisionLabel(bill);

  return (
    <ModalShell title={bill.venue_name} subtitle={`${bill.bill_number}${rev ? ` · ${rev}` : ""}`} onClose={onClose} dismissible={!busy} maxWidthClass="max-w-xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-[family-name:var(--font-bebas)] text-3xl tracking-[0.04em] text-white">{formatRupees(bill.amount_due_paise)}</p>
        <div className="flex flex-wrap gap-2">
          {badge ? <StatusBadge text={badge.text} tone={badge.tone} /> : null}
          <StatusBadge text={statusLabel(bill)} tone={settled ? "green" : bill.status === "rejected" ? "red" : "neutral"} />
          {bill.escalated ? <StatusBadge text="With the admin" tone="amber" /> : null}
        </div>
      </div>
      {bill.due_at && !settled ? <p className="mt-1 text-xs text-zinc-400">Due by the end of {formatDue(bill.due_at)} (India time).</p> : null}
      {bill.close_reason ? (
        <p className="mt-3 whitespace-pre-wrap break-words rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-300">
          Admin&apos;s reason: {bill.close_reason}
        </p>
      ) : null}
      {bill.clear_reason ? (
        <p className="mt-3 whitespace-pre-wrap break-words rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-300">
          Venue&apos;s reason: {bill.clear_reason}
        </p>
      ) : null}
      {bill.lines.some((l) => l.warning) ? (
        <p className="mt-3 rounded-xl border border-amber-400/50 bg-amber-400/10 p-3 text-sm text-amber-100">
          A show or spot on this bill changed after it was sent. The venue can remove the fee with a revised bill.
        </p>
      ) : null}

      <div className="mt-5">
        <p className={LABEL}>Spots</p>
        <BillLines lines={bill.lines} />
      </div>

      <RevisionChanges changes={changes} />

      {bill.payee_upi_id ? (
        <div className="mt-5">
          <p className={LABEL}>Where to pay</p>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.03] p-3">
            <p className="min-w-0 text-sm text-zinc-300">
              <span className="font-bold text-white">{bill.payee_upi_id}</span>
              {bill.payee_name ? ` (${bill.payee_name})` : ""}
            </p>
            <CopyButton text={bill.payee_upi_id} label="Copy UPI ID" />
          </div>
          {bill.needs_action && bill.has_qr ? <PaymentQr billId={bill.id} /> : null}
          <p className="mt-2 text-xs text-zinc-500">
            {bill.utr_required
              ? "This venue needs the 12-digit payment reference (UTR) when you submit your payment."
              : "The 12-digit payment reference (UTR) is optional for this venue."}
          </p>
        </div>
      ) : null}

      {onRefresh && bill.needs_action && bill.payee_upi_id ? (
        // Keyed by status, so a refreshed bill starts with an empty form.
        <SubmitPaymentForm key={`${bill.id}:${bill.status}`} bill={bill} onBusyChange={setBusy} onRefresh={onRefresh} />
      ) : null}

      {onRefresh && review ? (
        <ReviewPanel key={`review:${bill.id}:${bill.status}`} bill={bill} review={review} onBusyChange={setBusy} onRefresh={onRefresh} />
      ) : null}

      <SubmissionHistory submissions={submissions} showRevision={bill.revision > 1} closedByAdmin={bill.status === "closed_by_admin"} />

      <div className="mt-5">
        <p className={LABEL}>Messages</p>
        <div className="mt-2">
          <MessageThread messages={thread} />
        </div>
      </div>

      <div className="mt-5">
        <CtaButton type="button" onClick={onClose} disabled={busy}>
          Go back
        </CtaButton>
      </div>
    </ModalShell>
  );
}
