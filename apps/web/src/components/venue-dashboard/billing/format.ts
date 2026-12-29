import type { BillLineOwnerCancelCategory, OwnerBillingInactiveReason } from "@repo/types";

/** Paise to a rupee string, e.g. 15000 -> "₹150.00". Display only; the server owns every amount. */
export function formatRupees(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "2026-12-02" -> "2 Dec 2026". Parsed as a plain calendar date, never shifted by the time zone. */
export function formatDay(ymd: string | null | undefined): string {
  if (!ymd) return "";
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return ymd;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** "13:15:00" -> "13:15". */
export function formatTime(t: string): string {
  return t.slice(0, 5);
}

export function formatRange(from: string | null, to: string | null): string {
  if (!from && !to) return "";
  if (from && to && from !== to) return `${formatDay(from)} to ${formatDay(to)}`;
  return formatDay(from ?? to);
}

export const CANCEL_CATEGORY_LABELS: Record<BillLineOwnerCancelCategory, string> = {
  paid_earlier: "Already paid earlier",
  negotiated: "Fee agreed differently",
  no_show_waived: "No-show, fee waived",
  show_not_held: "Show was not held",
  price_error: "Wrong price",
  other: "Other (note required)",
};

export const SPOT_TYPE_LABELS: Record<string, string> = {
  busking: "Busking spot",
  non_busking: "Non-busking spot",
  hosting: "Hosting",
};

export function inactiveMessage(reason: OwnerBillingInactiveReason | null): string {
  switch (reason) {
    case "venue_not_active":
      return "Billing is paused while your venue is not live.";
    case "ambiguous_venue":
      return "Billing needs exactly one venue on your account. Contact support.";
    default:
      return "Billing isn't active for your venue yet.";
  }
}

const MESSAGES: Record<string, string> = {
  state_changed: "This changed while you were looking. The list has been refreshed; please check it and try again.",
  batch_open: "A billing batch is already open. Review it or discard it first.",
  billing_off: "Billing isn't active for your venue yet.",
  venue_not_active: "Billing is paused while your venue is not live.",
  ambiguous_venue: "Billing needs exactly one venue on your account.",
  nothing_to_bill: "There is nothing to bill for that choice.",
  nothing_to_send: "None of these bills can be sent right now.",
  review_needed: "Some bills changed after they were made. Check them and confirm before sending.",
  payee_missing: "Add the UPI ID comedians should pay before sending bills.",
  source_not_billable: "That spot can no longer be billed.",
  confirmation_required: "Type the word exactly as shown to confirm.",
  note_required: "Add a short note (at least 3 characters).",
  bad_range: "Choose a start date on or before the end date, with the end date no later than today.",
  invalid_upi: "That UPI ID doesn't look right. Check it and try again.",
  invalid_name: "Enter the name the UPI account is registered under.",
  invalid_due_days: "Due days must be a whole number from 3 to 14.",
  not_found: "That could not be found. Refresh and try again.",
  unsupported_type: "Use a PNG, JPEG or WebP image.",
  bad_image: "That image couldn't be read. Try another file.",
  image_too_large: "That image is too large. Use a smaller one.",
  file_too_large: "The file is over 5 MB.",
  qr_unreadable: "No QR code could be read from that image. Upload a clear, uncropped one.",
  qr_multiple: "That image has more than one QR code. Upload only your payment QR.",
  qr_not_upi: "That QR code is not a UPI payment code.",
  qr_wrong_upi: "That QR pays a different UPI ID from the one saved here.",
  qr_fixed_amount: "That QR has a fixed amount. Upload one without an amount.",
  qr_not_configured: "QR upload isn't set up on the server yet.",
  no_qr: "There is no QR to remove.",
  invalid_reason: "Add a reason (at least 3 characters).",
  rate_limited: "Too many tries. Wait a while and try again.",
};

export function billingErrorMessage(code: string | undefined): string {
  return (code && MESSAGES[code]) || "Something went wrong. Please try again.";
}
