import type { AdminBillRow, AdminEscalationReason } from "@repo/types";

import type { BadgeTone } from "@/components/payments/format";

export const BILL_STATUS: Record<string, { text: string; tone: BadgeTone }> = {
  sent: { text: "Awaiting payment", tone: "neutral" },
  submitted: { text: "Payment waiting for the venue", tone: "amber" },
  rejected: { text: "Payment rejected", tone: "red" },
  review_requested: { text: "Review requested", tone: "amber" },
  accepted: { text: "Accepted", tone: "green" },
  paid_offline: { text: "Received outside the app", tone: "green" },
  waived: { text: "Waived", tone: "green" },
  closed_by_admin: { text: "Closed by admin", tone: "neutral" },
};

export function daysSince(iso: string): number {
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000));
}

/** Why a bill is in the queue, in plain words. */
export function reasonText(reason: AdminEscalationReason, bill: AdminBillRow): string {
  if (reason === "asked") return "Comedian asked for the admin";
  if (reason === "rejections") return `Rejected ${bill.reject_count} times`;
  if (reason === "pair_rejections") return "Repeated rejections between these two";
  const days = daysSince(bill.status_changed_at);
  return bill.status === "submitted" ? `Payment unchecked for ${days} days` : `Review unanswered for ${days} days`;
}

const ACTIONS: Record<string, string> = {
  bill_sent: "Bill sent",
  line_cancelled: "Fee removed",
  line_restored: "Fee added back",
  line_released_by_system: "Fee for a cancelled show removed",
  review_requested: "Review requested",
  review_answered: "Venue replied",
  bill_revised: "Bill revised",
  payment_submitted: "Payment submitted",
  payment_accepted: "Payment accepted",
  payment_rejected: "Payment rejected",
  bill_waived: "Bill waived",
  bill_cleared_offline: "Marked received outside the app",
  bill_closed_by_admin: "Closed by admin",
  bill_reopened: "Reopened by admin",
  escalation_requested: "Admin requested",
  proof_viewed_by_admin: "Screenshot viewed by admin",
};

export const actionText = (action: string) => ACTIONS[action] ?? action.replace(/_/g, " ");

/** "8 Dec 2026, 22:15" in India time. */
export function instant(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  });
}
