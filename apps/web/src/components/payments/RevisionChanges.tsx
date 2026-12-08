import type { BillRevisionChange } from "@repo/types";

import { CANCEL_CATEGORY_LABELS } from "@/components/venue-dashboard/billing/format";

import { lineTitle } from "./BillLines";
import { formatRupees } from "./format";

const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";

function reason(r: BillRevisionChange["removed"][number]): string {
  if (r.category === "source_cancelled") return "The spot or show was cancelled";
  const label = CANCEL_CATEGORY_LABELS[r.category];
  return r.note ? `${label}: ${r.note}` : label;
}

// What each revision removed or added back, newest first. Notes are plain text only.
export default function RevisionChanges({ changes }: { changes: BillRevisionChange[] }) {
  if (changes.length === 0) return null;
  return (
    <div className="mt-5">
      <p className={LABEL}>What changed</p>
      <ul className="mt-2 grid gap-2">
        {changes.map((c) => (
          <li key={c.revision} className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-300">
            <p className="font-semibold text-white">
              Revision {c.revision}:{" "}
              {c.previous_amount_paise === null ? "" : `${formatRupees(c.previous_amount_paise)} to `}
              {formatRupees(c.amount_paise)}
            </p>
            {c.removed.map((r) => (
              <p key={r.id} className="mt-1 break-words">
                <span className="text-red-300">Removed</span> {lineTitle(r)} ({formatRupees(r.amount_paise)})
                <span className="block text-xs text-zinc-400">{reason(r)}</span>
              </p>
            ))}
            {c.added_back.map((a) => (
              <p key={a.id} className="mt-1">
                <span className="text-amber-200">Added back</span> {lineTitle(a)} ({formatRupees(a.amount_paise)})
              </p>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}
