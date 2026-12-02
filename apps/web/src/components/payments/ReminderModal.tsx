"use client";

import type { ComedianBillView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";

import StatusBadge from "./StatusBadge";
import { dueBadge, formatDue, formatRupees, statusLabel } from "./format";

interface ReminderModalProps {
  /** Only bills that need action (`sent` or `rejected`). The caller decides when to show this. */
  bills: ComedianBillView[];
  onView: () => void;
  onLater: () => void;
}

// Shown on /home when something is owed or a payment was rejected. Each bill is its own row:
// there is deliberately no combined total (D1). Render this at page level, outside glass panels.
export default function ReminderModal({ bills, onView, onLater }: ReminderModalProps) {
  if (bills.length === 0) return null;
  return (
    <ModalShell
      title="Payments need you"
      subtitle={bills.length === 1 ? "1 bill needs your attention" : `${bills.length} bills need your attention`}
      onClose={onLater}
      spineColor="#f59e0b"
    >
      <ul className="grid gap-2">
        {bills.map((b) => {
          const badge = dueBadge(b);
          return (
            <li key={b.id} className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <div className="flex items-start justify-between gap-3">
                <p className="min-w-0 truncate font-bold text-white">{b.venue_name}</p>
                <p className="shrink-0 font-[family-name:var(--font-bebas)] text-xl tracking-[0.04em] text-white">
                  {formatRupees(b.amount_due_paise)}
                </p>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {badge ? <StatusBadge text={badge.text} tone={badge.tone} /> : null}
                {b.status === "rejected" ? <StatusBadge text={statusLabel(b)} tone="red" /> : null}
              </div>
              {b.due_at ? <p className="mt-1 text-xs text-zinc-500">Due {formatDue(b.due_at)}</p> : null}
            </li>
          );
        })}
      </ul>
      <div className="mt-5 flex flex-wrap items-center gap-6">
        <CtaButton type="button" onClick={onView}>
          View bills
        </CtaButton>
        <CtaButton type="button" onClick={onLater}>
          Remind me later
        </CtaButton>
      </div>
    </ModalShell>
  );
}
