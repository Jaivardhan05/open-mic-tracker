import type { BillStatus, ComedianBillView } from "@repo/types";

export { formatDay, formatRange, formatRupees, formatTime, SPOT_TYPE_LABELS } from "@/components/venue-dashboard/billing/format";

export const SETTLED_STATUSES: BillStatus[] = ["accepted", "paid_offline", "waived", "closed_by_admin"];

export function isSettled(bill: ComedianBillView): boolean {
  return SETTLED_STATUSES.includes(bill.status);
}

/** The status in plain words, for the comedian. */
export function statusLabel(bill: ComedianBillView): string {
  switch (bill.status) {
    case "sent":
      return "Payment due";
    case "rejected":
      return "Payment rejected: action needed";
    case "review_requested":
      return "Review requested: waiting for the venue";
    case "submitted":
      return "Payment submitted: waiting for the venue";
    case "accepted":
      return "Paid";
    case "paid_offline":
      return "Received outside the app";
    case "waived":
      return "Waived";
    case "closed_by_admin":
      return "Closed by admin";
    default:
      return bill.status;
  }
}

export type BadgeTone = "red" | "amber" | "neutral" | "green";

/** The due-date badge. Only bills that are still owed get one. */
export function dueBadge(bill: ComedianBillView): { text: string; tone: BadgeTone } | null {
  if (!bill.needs_action || bill.days_left === null) return null;
  if (bill.overdue) {
    const n = Math.abs(bill.days_left);
    return { text: n === 0 ? "Overdue" : `Overdue by ${n} day${n === 1 ? "" : "s"}`, tone: "red" };
  }
  if (bill.days_left === 0) return { text: "Due today", tone: "amber" };
  return {
    text: `Due in ${bill.days_left} day${bill.days_left === 1 ? "" : "s"}`,
    tone: bill.due_soon ? "amber" : "neutral",
  };
}

export const TONE_CLASS: Record<BadgeTone, string> = {
  red: "border-red-500/50 bg-red-500/10 text-red-300",
  amber: "border-amber-400/50 bg-amber-400/10 text-amber-200",
  neutral: "border-white/15 bg-white/[0.04] text-zinc-300",
  green: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
};

/** "10 Dec 2026" from an instant, in India time. */
export function formatDue(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}

export function revisionLabel(bill: ComedianBillView): string | null {
  return bill.revision > 1 ? `Revision ${bill.revision} of ${bill.original_bill_number ?? bill.bill_number}` : null;
}
