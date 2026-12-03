"use client";

import { useState } from "react";

import type { ComedianBillMessageView, ComedianBillView, ComedianSubmissionView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";

import CopyButton from "./CopyButton";
import MessageThread from "./MessageThread";
import StatusBadge from "./StatusBadge";
import SubmissionHistory from "./SubmissionHistory";
import SubmitPaymentForm from "./SubmitPaymentForm";
import {
  SPOT_TYPE_LABELS,
  dueBadge,
  formatDay,
  formatDue,
  formatRupees,
  formatTime,
  isSettled,
  revisionLabel,
  statusLabel,
} from "./format";

interface BillDetailSheetProps {
  bill: ComedianBillView;
  thread: ComedianBillMessageView[];
  submissions?: ComedianSubmissionView[];
  /** Re-reads the bill. Without it the sheet is read-only (the design preview). */
  onRefresh?: () => void;
  onClose: () => void;
}

const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";

// Everything about one bill: the spots, who to pay, the form to submit proof of payment (while the
// bill needs it), what was already submitted, and the messages. Asking for a review comes later.
// Render this OUTSIDE any glass panel (a fixed overlay inside one is clipped by its backdrop-filter).
export default function BillDetailSheet({ bill, thread, submissions = [], onRefresh, onClose }: BillDetailSheetProps) {
  const [uploading, setUploading] = useState(false);
  const badge = dueBadge(bill);
  const settled = isSettled(bill);
  const rev = revisionLabel(bill);

  return (
    <ModalShell title={bill.venue_name} subtitle={`${bill.bill_number}${rev ? ` · ${rev}` : ""}`} onClose={onClose} dismissible={!uploading} maxWidthClass="max-w-xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-[family-name:var(--font-bebas)] text-3xl tracking-[0.04em] text-white">{formatRupees(bill.amount_due_paise)}</p>
        <div className="flex flex-wrap gap-2">
          {badge ? <StatusBadge text={badge.text} tone={badge.tone} /> : null}
          <StatusBadge text={statusLabel(bill)} tone={settled ? "green" : bill.status === "rejected" ? "red" : "neutral"} />
          {bill.with_admin ? <StatusBadge text="With the admin" tone="amber" /> : null}
        </div>
      </div>
      {bill.due_at && !settled ? <p className="mt-1 text-xs text-zinc-400">Due by the end of {formatDue(bill.due_at)} (India time).</p> : null}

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
          <p className="mt-2 text-xs text-zinc-500">
            {bill.utr_required
              ? "This venue needs the 12-digit payment reference (UTR) when you submit your payment."
              : "The 12-digit payment reference (UTR) is optional for this venue."}
          </p>
        </div>
      ) : null}

      {onRefresh && bill.needs_action && bill.payee_upi_id ? (
        // Keyed by status, so a refreshed bill starts with an empty form.
        <SubmitPaymentForm key={`${bill.id}:${bill.status}`} bill={bill} onBusyChange={setUploading} onRefresh={onRefresh} />
      ) : null}

      <SubmissionHistory submissions={submissions} />

      <div className="mt-5">
        <p className={LABEL}>Messages</p>
        <div className="mt-2">
          <MessageThread messages={thread} />
        </div>
      </div>

      <div className="mt-5">
        <CtaButton type="button" onClick={onClose} disabled={uploading}>
          Close
        </CtaButton>
      </div>
    </ModalShell>
  );
}
