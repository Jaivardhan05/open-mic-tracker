"use client";

import type { ComedianBillView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import StatusBadge from "./StatusBadge";
import { dueBadge, formatRupees } from "./format";

interface HomeBillsCardProps {
  /** Bills that need action. Renders nothing when there are none. */
  bills: ComedianBillView[];
  onViewAll: () => void;
}

const MAX_ROWS = 3;

// The quiet card on /home. Lists up to three bills, each on its own line; no combined total.
export default function HomeBillsCard({ bills, onViewAll }: HomeBillsCardProps) {
  if (bills.length === 0) return null;
  const shown = bills.slice(0, MAX_ROWS);
  const more = bills.length - shown.length;
  return (
    <section className="mt-8 px-4 md:px-6" aria-labelledby="home-payments-heading">
      <div className="glass-panel rounded-2xl p-5">
        <h2 id="home-payments-heading" className="font-[family-name:var(--font-bebas)] text-2xl uppercase tracking-[0.04em] text-white">
          Payments
        </h2>
        <p className="mt-1 text-sm text-zinc-400">
          {bills.length === 1 ? "1 bill needs your attention." : `${bills.length} bills need your attention.`}
        </p>
        <ul className="mt-3 grid gap-2">
          {shown.map((b) => {
            const badge = dueBadge(b);
            return (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="min-w-0 truncate text-zinc-200">
                  {b.venue_name} · <span className="font-bold text-white">{formatRupees(b.amount_due_paise)}</span>
                </span>
                {badge ? <StatusBadge text={badge.text} tone={badge.tone} /> : null}
              </li>
            );
          })}
        </ul>
        {more > 0 ? <p className="mt-2 text-xs text-zinc-500">and {more} more</p> : null}
        <div className="mt-3">
          <CtaButton type="button" className="min-h-[44px]" onClick={onViewAll}>
            View all
          </CtaButton>
        </div>
      </div>
    </section>
  );
}
