"use client";

import { useState } from "react";

import type { AdminBillDetail, OwnerSubmissionView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";
import ConfirmByTyping, { matchesTypedWord } from "@/components/admin/ConfirmByTyping";
import BillLines from "@/components/payments/BillLines";
import MessageThread from "@/components/payments/MessageThread";
import RevisionChanges from "@/components/payments/RevisionChanges";
import StatusBadge from "@/components/payments/StatusBadge";
import { formatDue } from "@/components/payments/format";
import ProofViewer from "@/components/venue-dashboard/billing/ProofViewer";
import { formatRupees } from "@/components/venue-dashboard/billing/format";
import { closeBill, fetchAdminProofUrl, reopenBill } from "@/hooks/useAdminPayments";

import { BILL_STATUS, actionText, instant, reasonText } from "./format";

const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";
const INPUT =
  "mt-1 w-full rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 text-sm text-white outline-none focus:border-[#38bdf8]/70 disabled:opacity-50";
const BOX = "whitespace-pre-wrap break-words rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-300";

interface AdminBillModalProps {
  detail: AdminBillDetail;
  onRefresh: () => void;
  /** A close or reopen went through; the message is for a toast. */
  onDone: (message: string) => void;
  onClose: () => void;
}

// One bill as the admin sees it. There is deliberately no way to accept or reject a payment here.
export default function AdminBillModal({ detail, onRefresh, onDone, onClose }: AdminBillModalProps) {
  const { bill, submissions } = detail;
  const [busy, setBusy] = useState(false);
  const status = BILL_STATUS[bill.status] ?? { text: bill.status, tone: "neutral" as const };
  const subtitle =
    bill.revision > 1 ? `${bill.bill_number} · Revision ${bill.revision} of ${bill.original_bill_number ?? bill.bill_number}` : bill.bill_number;

  return (
    <ModalShell title={`${bill.comedian_name} · ${bill.venue_name}`} subtitle={subtitle} onClose={onClose} dismissible={!busy} maxWidthClass="max-w-xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-[family-name:var(--font-bebas)] text-3xl tracking-[0.04em] text-white">{formatRupees(bill.amount_due_paise)}</p>
        <StatusBadge text={status.text} tone={status.tone} />
      </div>
      <p className="mt-1 text-xs text-zinc-400">
        {detail.owner_name ? `Venue owner: ${detail.owner_name}. ` : ""}
        {detail.payee_upi_id ? `Pays to ${detail.payee_upi_id}. ` : ""}
        {bill.due_at ? `Due ${formatDue(bill.due_at)}.` : ""}
      </p>
      {bill.reasons.length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {bill.reasons.map((r) => (
            <StatusBadge key={r} text={reasonText(r, bill)} tone="amber" />
          ))}
        </div>
      ) : null}
      {bill.clear_reason ? <p className={`mt-3 ${BOX}`}>Venue&apos;s reason: {bill.clear_reason}</p> : null}
      {bill.close_reason ? <p className={`mt-3 ${BOX}`}>Admin&apos;s reason: {bill.close_reason}</p> : null}

      <div className="mt-5">
        <p className={LABEL}>Spots</p>
        <BillLines lines={detail.lines} />
      </div>

      <RevisionChanges changes={detail.changes} />

      {submissions.length > 0 ? (
        <div className="mt-5">
          <p className={LABEL}>Payment attempts</p>
          <p className="mt-1 text-xs text-zinc-500">Every time you open a screenshot, it is recorded in the bill&apos;s history.</p>
          <ul className="mt-2 grid gap-2">
            {submissions.map((s) => (
              <Attempt key={s.id} submission={s} billStatus={bill.status} onViewed={onRefresh} />
            ))}
          </ul>
        </div>
      ) : null}

      <div className="mt-5">
        <p className={LABEL}>Messages</p>
        <div className="mt-2">
          <MessageThread messages={detail.thread} viewer="admin" />
        </div>
      </div>

      <div className="mt-5">
        <p className={LABEL}>History</p>
        <ul className="mt-2 grid gap-1">
          {detail.history.map((h) => (
            <li key={h.id} className="break-words text-xs text-zinc-400">
              <span className="text-zinc-500">{instant(h.created_at)}</span> · {actionText(h.action)}
              {h.actor_name ? ` by ${h.actor_name}` : ""}
              {h.reason ? `: ${h.reason.replace(/_/g, " ")}` : ""}
            </li>
          ))}
        </ul>
      </div>

      {detail.can_close ? <Action kind="close" bill={bill} busy={busy} onBusyChange={setBusy} onRefresh={onRefresh} onDone={onDone} /> : null}
      {detail.can_reopen ? <Action kind="reopen" bill={bill} busy={busy} onBusyChange={setBusy} onRefresh={onRefresh} onDone={onDone} /> : null}

      <div className="mt-5">
        <CtaButton type="button" onClick={onClose} disabled={busy}>
          Go back
        </CtaButton>
      </div>
    </ModalShell>
  );
}

// Screenshots stay hidden until asked for, so a view is only recorded when someone really looks.
function Attempt({ submission: s, billStatus, onViewed }: { submission: OwnerSubmissionView; billStatus: string; onViewed: () => void }) {
  const [show, setShow] = useState(false);
  const state =
    s.status === "accepted"
      ? { text: "Accepted", tone: "green" as const }
      : s.status === "rejected"
        ? { text: "Rejected", tone: "red" as const }
        : { text: billStatus === "closed_by_admin" ? "Not decided" : "Waiting for the venue", tone: "amber" as const };

  return (
    <li className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-300">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          Revision {s.revision}, attempt {s.attempt_no}, {instant(s.submitted_at)}
        </span>
        <StatusBadge text={state.text} tone={state.tone} />
      </div>
      <p className="mt-1 text-xs text-zinc-400">{s.utr ? `UTR given: ${s.utr}` : "No UTR given"}</p>
      {s.duplicate_flag !== "none" ? <p className="mt-1 text-xs text-amber-200">A screenshot here matches one submitted before.</p> : null}
      {s.decision_reason ? <p className="mt-1 break-words text-xs text-red-300">Venue&apos;s reason: {s.decision_reason}</p> : null}
      <div>
        <CtaButton type="button" className="min-h-[44px]" onClick={() => setShow((v) => !v)}>
          {show ? "Hide screenshots" : "View screenshots"}
        </CtaButton>
      </div>
      {show ? <ProofViewer fileIds={s.file_ids} fetchUrl={fetchAdminProofUrl} onLoaded={onViewed} /> : null}
    </li>
  );
}

interface ActionProps {
  kind: "close" | "reopen";
  bill: AdminBillDetail["bill"];
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onRefresh: () => void;
  onDone: (message: string) => void;
}

function Action({ kind, bill, busy, onBusyChange, onRefresh, onDone }: ActionProps) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [word, setWord] = useState("");
  const [error, setError] = useState("");
  const closing = kind === "close";
  const ready = reason.trim().length >= 10 && (!closing || matchesTypedWord(word, "close")) && !busy;

  async function run() {
    setError("");
    onBusyChange(true);
    const r = closing ? await closeBill(bill, reason.trim(), word) : await reopenBill(bill, reason.trim());
    onBusyChange(false);
    if (r.success) return onDone(closing ? `Bill ${bill.bill_number} closed.` : `Bill ${bill.bill_number} reopened.`);
    setError(r.error);
    if (r.stale) onRefresh();
  }

  if (!open) {
    return (
      <div className="mt-5">
        <CtaButton type="button" variant={closing ? "danger" : "default"} className="min-h-[44px]" disabled={busy} onClick={() => setOpen(true)}>
          {closing ? "Close this bill" : "Reopen this bill"}
        </CtaButton>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-red-400">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mt-5 rounded-xl border border-amber-400/40 p-4">
      <p className="text-sm text-zinc-300">
        {closing
          ? "Closing means the comedian owes nothing more on this bill. It does not accept or reject any payment."
          : "Reopening makes this bill open again with a new due date. A payment that was never decided goes back to the venue to check."}
      </p>
      <label className="mt-3 block text-sm text-zinc-200">
        Reason (the comedian and the venue will see it)
        <textarea className={`${INPUT} min-h-[96px]`} maxLength={500} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
      </label>
      <p className="mt-1 text-xs text-zinc-500">At least 10 characters.</p>
      {closing ? (
        <div className="mt-3">
          <ConfirmByTyping id={`close-${bill.id}`} word="close" value={word} onChange={setWord} disabled={busy} />
        </div>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-6">
        <CtaButton type="button" variant={closing ? "danger" : "default"} disabled={!ready} onClick={() => void run()}>
          {busy ? "Saving…" : closing ? "Close bill" : "Reopen bill"}
        </CtaButton>
        <CtaButton type="button" disabled={busy} onClick={() => setOpen(false)}>
          Back
        </CtaButton>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-red-400">
          {error}
        </p>
      ) : null}
    </div>
  );
}
