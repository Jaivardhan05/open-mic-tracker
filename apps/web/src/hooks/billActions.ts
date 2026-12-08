import { authorizedFetch } from "@/lib/apiClient";

import { announceBillingChanged } from "./useMyBills";

// The review actions of Step 7, for both sides. The server is the authority on every rule; the
// screens only avoid sending what it would refuse.

export type BillActionResult =
  | { success: true }
  /** `stale` means the bill is no longer what the screen shows: re-read it. */
  | { success: false; error: string; stale?: boolean };

const UNSURE = "Couldn't reach the server. Check the bill before you try again.";

const MESSAGES: Record<string, string> = {
  state_changed: "This bill changed while you were looking. It has been refreshed; please check it again.",
  not_found: "That bill could not be found. Refresh and try again.",
  invalid_message: "The message is too short or too long.",
  rounds_exhausted: "You've used all your review requests on this bill.",
  not_yet: "You can ask for the admin once your review requests are used up.",
  invalid_reason: "Write a reason of 5 to 500 characters.",
  confirmation_required: "Type the word exactly to confirm.",
  note_required: "Write a message of 5 to 1000 characters.",
  line_note_required: "Each fee note needs 3 to 500 characters, and 'Other' needs a note.",
  bad_category: "Pick a reason for each fee.",
  bad_lines: "Those fees have changed. Please check the bill again.",
  nothing_to_change: "Pick at least one fee.",
  already_reinstated: "A fee can be added back only once.",
  source_not_billable: "That spot or show was cancelled, so the fee can't be added back.",
  revisions_exhausted: "This bill has been revised as often as allowed. Only fees for cancelled shows can still be removed.",
  last_line: "You can't remove every fee. Close the bill instead.",
  nothing_to_pay: "Only free spots would be left. Close the bill instead.",
  billing_off: "Billing is switched off, so fees can't be added back.",
  venue_not_active: "Your venue isn't active, so fees can't be added back.",
  ambiguous_venue: "Your account has more than one venue. Contact support.",
  rate_limited: "Too many tries. Wait a minute and try again.",
};

const STALE = new Set(["state_changed", "not_found", "source_not_billable", "already_reinstated", "bad_lines"]);

async function post(path: string, body: Record<string, unknown>): Promise<BillActionResult> {
  try {
    const res = await authorizedFetch(path, { method: "POST", body: JSON.stringify(body) });
    if (res.ok) {
      announceBillingChanged();
      return { success: true };
    }
    const data = (await res.json().catch(() => null)) as { code?: string; retry_after_seconds?: number } | null;
    if (res.status >= 500) return { success: false, error: UNSURE };
    const code = data?.code ?? "";
    if (code === "cooldown") {
      const minutes = Math.max(1, Math.ceil((data?.retry_after_seconds ?? 60) / 60));
      return { success: false, error: `Wait ${minutes} minute${minutes === 1 ? "" : "s"} before sending another message.` };
    }
    return { success: false, error: MESSAGES[code] ?? "Something went wrong. Please try again.", stale: STALE.has(code) };
  } catch (err) {
    const expired = err instanceof Error && /session has expired/i.test(err.message);
    return { success: false, error: expired ? (err as Error).message : UNSURE };
  }
}

export interface BillTarget {
  id: string;
  status: string;
  revision: number;
}

const expected = (b: BillTarget) => ({ expected_status: b.status, expected_revision: b.revision });
const mine = (b: BillTarget, action: string) => `/api/me/bills/${encodeURIComponent(b.id)}/${action}`;
const owners = (b: BillTarget, action: string) => `/api/owner/billing/bills/${encodeURIComponent(b.id)}/${action}`;

export const requestReview = (b: BillTarget, message: string) => post(mine(b, "review"), { ...expected(b), message });
export const askAdmin = (b: BillTarget) => post(mine(b, "ask-admin"), expected(b));
export const replyToReview = (b: BillTarget, message: string) => post(owners(b, "reply"), { ...expected(b), message });
export const reviseBill = (
  b: BillTarget,
  change: { cancel?: { line_id: string; category?: string; note?: string }[]; add_back?: string[]; note: string; confirm?: string },
) => post(owners(b, "revise"), { ...expected(b), ...change });
export const clearBill = (b: BillTarget, action: "waive" | "received", reason: string, confirm: string) =>
  post(owners(b, "clear"), { ...expected(b), action, reason, confirm });
