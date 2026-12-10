import type { HistoryEntry, HistoryOutcome } from "@repo/types";

export const OUTCOME_TEXT: Record<HistoryOutcome, string> = {
  paid_upi: "Paid by UPI",
  received_outside: "Received outside the app",
  waived: "Waived (not paid)",
  closed_by_admin: "Closed by admin",
};

const IST = "Asia/Kolkata";

// A leading = + - @ would be run as a formula by a spreadsheet, and venue and comedian names are
// typed by users.
function cell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function historyCsv(entries: HistoryEntry[]): string {
  const rows = entries.map((e) => {
    const at = new Date(e.settled_at);
    return [
      cell(at.toLocaleDateString("en-CA", { timeZone: IST })),
      cell(at.toLocaleTimeString("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit" })),
      cell(e.bill_number),
      cell(e.comedian_name),
      cell(e.venue_name),
      cell(OUTCOME_TEXT[e.outcome]),
      cell((e.amount_paise / 100).toFixed(2)),
      // Written as text, or a spreadsheet rounds the 12 digits.
      e.utr && /^\d{12}$/.test(e.utr) ? `="${e.utr}"` : cell(""),
    ].join(",");
  });
  return ["Date,Time,Bill,Comedian,Venue,Result,Amount (INR),UTR", ...rows].join("\r\n");
}

export function downloadCsv(name: string, csv: string) {
  // The byte order mark makes spreadsheets read the file as UTF-8.
  const url = URL.createObjectURL(new Blob(["﻿", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
