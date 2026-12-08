"use client";

import type { ComedianBillView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import CopyButton from "./CopyButton";
import StatusBadge from "./StatusBadge";
import { dueBadge, formatDue, formatRange, formatRupees, isSettled, revisionLabel, statusLabel } from "./format";

interface BillCardProps {
  bill: ComedianBillView;
  onOpen: (billId: string) => void;
}

// One bill, on its own. A comedian's bills at two venues (or two bills at one venue) are
// separate cards: nothing here adds them up or links them (decision D1).
export default function BillCard({ bill, onOpen }: BillCardProps) {
  const badge = dueBadge(bill);
  const settled = isSettled(bill);
  const rev = revisionLabel(bill);

  return (
    <article className={`glass-panel rounded-2xl p-5 ${settled ? "opacity-80" : ""}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate font-bold text-white">{bill.venue_name}</h3>
          <p className="text-xs text-zinc-500">
            {bill.bill_number}
            {rev ? ` · ${rev}` : ""}
          </p>
        </div>
        <p className="shrink-0 font-[family-name:var(--font-bebas)] text-2xl tracking-[0.04em] text-white">
          {formatRupees(bill.amount_due_paise)}
        </p>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {badge ? <StatusBadge text={badge.text} tone={badge.tone} /> : null}
        <StatusBadge text={statusLabel(bill)} tone={settled ? "green" : bill.status === "rejected" ? "red" : "neutral"} />
        {bill.escalated ? <StatusBadge text="With the admin" tone="amber" /> : null}
        {bill.lines.some((l) => l.warning) ? <StatusBadge text="A show changed" tone="amber" /> : null}
      </div>

      <p className="mt-2 text-xs text-zinc-400">
        {formatRange(bill.covers_from, bill.covers_to)} · {bill.lines.length} spot{bill.lines.length === 1 ? "" : "s"}
        {bill.due_at && !settled ? ` · due ${formatDue(bill.due_at)}` : ""}
      </p>

      {bill.needs_action && bill.payee_upi_id ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.03] p-3">
          <p className="min-w-0 text-xs text-zinc-400">
            Pay <span className="font-bold text-white">{bill.payee_upi_id}</span>
            {bill.payee_name ? ` (${bill.payee_name})` : ""}
          </p>
          <CopyButton text={bill.payee_upi_id} label="Copy UPI ID" />
        </div>
      ) : null}

      <div className="mt-3">
        <CtaButton type="button" className="min-h-[44px]" onClick={() => onOpen(bill.id)}>
          {bill.needs_action ? "View details and submit payment" : "View details"}
        </CtaButton>
      </div>
    </article>
  );
}
