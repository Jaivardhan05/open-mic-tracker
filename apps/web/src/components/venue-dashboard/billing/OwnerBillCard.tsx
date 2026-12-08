"use client";

import type { OwnerBillView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import StatusBadge from "@/components/payments/StatusBadge";
import { formatDue } from "@/components/payments/format";

import { formatRange, formatRupees } from "./format";
import { ownerBadges } from "./paymentsFormat";

// One sent bill on the owner's payments page.
export default function OwnerBillCard({ bill, onOpen }: { bill: OwnerBillView; onOpen: (billId: string) => void }) {
  const waiting = bill.status === "submitted";
  // The border colour is set inline: .glass-panel's own border would win over a utility class.
  return (
    <article className="glass-panel rounded-2xl p-5" style={waiting ? { borderColor: "rgba(251,191,36,0.45)" } : undefined}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate font-bold text-white">{bill.comedian_name}</h3>
          <p className="text-xs text-zinc-500">
            {bill.bill_number}
            {bill.revision > 1 ? ` · Revision ${bill.revision} of ${bill.original_bill_number ?? bill.bill_number}` : ""}
          </p>
        </div>
        <p className="shrink-0 font-[family-name:var(--font-bebas)] text-2xl tracking-[0.04em] text-white">
          {formatRupees(bill.amount_due_paise)}
        </p>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {ownerBadges(bill).map((b) => (
          <StatusBadge key={b.text} text={b.text} tone={b.tone} />
        ))}
      </div>

      <p className="mt-2 text-xs text-zinc-400">
        {formatRange(bill.covers_from, bill.covers_to)} · {bill.lines.length} spot{bill.lines.length === 1 ? "" : "s"}
        {waiting && bill.waiting_since ? ` · submitted ${formatDue(bill.waiting_since)}` : ""}
        {(bill.status === "sent" || bill.status === "rejected") && bill.due_at ? ` · due ${formatDue(bill.due_at)}` : ""}
      </p>

      <div className="mt-3">
        <CtaButton type="button" className="min-h-[44px]" onClick={() => onOpen(bill.id)}>
          {waiting ? "Check this payment" : bill.status === "review_requested" ? "Read and reply" : "View details"}
        </CtaButton>
      </div>
    </article>
  );
}
