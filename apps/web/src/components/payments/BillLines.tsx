import type { ComedianBillLineView } from "@repo/types";

import { SPOT_TYPE_LABELS, formatDay, formatRupees, formatTime } from "./format";

export function lineTitle(l: ComedianBillLineView): string {
  return `${SPOT_TYPE_LABELS[l.spot_type] ?? l.label}, ${formatDay(l.show_date)}, ${formatTime(l.start_time)} to ${formatTime(l.end_time)}`;
}

const WARNING_TEXT = {
  cancelled: "This show or spot was cancelled",
  changed: "This show or spot changed after the bill was made",
} as const;

// The fees on a bill, for both sides, with a warning on any whose show changed after sending.
export default function BillLines({ lines }: { lines: ComedianBillLineView[] }) {
  return (
    <ul className="mt-2 grid gap-2">
      {lines.map((l) => (
        <li
          key={l.id}
          className={`flex items-center justify-between gap-3 rounded-xl border p-3 text-sm text-zinc-200 ${
            l.warning ? "border-amber-400/50 bg-amber-400/10" : "border-white/10 bg-white/[0.03]"
          }`}
        >
          <span className="min-w-0">
            {lineTitle(l)}
            {l.warning ? <span className="block text-xs text-amber-200">{WARNING_TEXT[l.warning]}</span> : null}
          </span>
          <span className="shrink-0 font-bold text-white">{l.amount_paise === 0 ? "Free" : formatRupees(l.amount_paise)}</span>
        </li>
      ))}
    </ul>
  );
}
