import type { OwnerBillView } from "@repo/types";

import type { BadgeTone } from "@/components/payments/format";

/** "150", "150.5", "₹1,500.00" -> paise; null for anything else. Whole-number arithmetic only. */
export function parseRupees(text: string): number | null {
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(text.replace(/[₹,\s]/g, ""));
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

const STATUS: Partial<Record<OwnerBillView["status"], { text: string; tone: BadgeTone }>> = {
  sent: { text: "Awaiting payment", tone: "neutral" },
  submitted: { text: "Waiting for your check", tone: "amber" },
  rejected: { text: "Rejected: awaiting a new payment", tone: "red" },
  review_requested: { text: "Review requested", tone: "amber" },
  accepted: { text: "Accepted", tone: "green" },
  paid_offline: { text: "Received outside the app", tone: "green" },
  waived: { text: "Waived", tone: "green" },
  closed_by_admin: { text: "Closed by admin", tone: "neutral" },
};

/** The status in plain words for the owner, plus anything that needs attention. */
export function ownerBadges(bill: OwnerBillView): { text: string; tone: BadgeTone }[] {
  const out = [STATUS[bill.status] ?? { text: bill.status, tone: "neutral" as BadgeTone }];
  if (bill.overdue) out.push({ text: "Overdue", tone: "red" });
  if (bill.escalated) out.push({ text: "With the admin", tone: "amber" });
  if (bill.lines.some((l) => l.warning)) out.push({ text: "A show changed", tone: "amber" });
  return out;
}
