import { useCallback, useEffect, useState } from "react";

import type { AdminBillDetail, AdminBillRow, AdminBillingVenues } from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";

// The admin payments page. The server is the authority on every rule; the screens only avoid
// sending what it would refuse.

const BASE = "/api/admin/payments";
const UNSURE = "Couldn't reach the server. Check again before you retry.";

const MESSAGES: Record<string, string> = {
  account_deactivated: "This bill belongs to a deactivated account. Reactivate it first.",
  state_changed: "This bill changed while you were looking. It has been refreshed; please check it again.",
  not_found: "That could not be found. Refresh and try again.",
  not_escalated: "This bill is no longer escalated, so it can't be closed.",
  invalid_reason: "Write a reason of 10 to 500 characters.",
  confirmation_required: "Type the word exactly to confirm.",
  invalid_date: "Pick a date that is today or earlier.",
  too_soon: "The owner was already reminded in the last 24 hours.",
  nothing_unbilled: "There is nothing waiting to be billed.",
  billing_off: "Billing is switched off for this venue.",
  venue_not_active: "This venue isn't active.",
  ambiguous_venue: "This owner has more than one venue, so billing can't run.",
  rate_limited: "Too many tries. Wait a minute and try again.",
};

export type AdminActionResult = { success: true } | { success: false; error: string; stale?: boolean };

async function send(method: "POST" | "PATCH", path: string, body?: Record<string, unknown>): Promise<AdminActionResult> {
  try {
    const res = await authorizedFetch(BASE + path, { method, body: body ? JSON.stringify(body) : undefined });
    if (res.ok) return { success: true };
    if (res.status >= 500) return { success: false, error: UNSURE };
    const code = ((await res.json().catch(() => null)) as { code?: string } | null)?.code ?? "";
    return {
      success: false,
      error: MESSAGES[code] ?? "Something went wrong. Please try again.",
      stale: code === "state_changed" || code === "not_found" || code === "not_escalated",
    };
  } catch (err) {
    const expired = err instanceof Error && /session has expired/i.test(err.message);
    return { success: false, error: expired ? (err as Error).message : UNSURE };
  }
}

type Target = { id: string; status: string; revision: number };
const expected = (b: Target) => ({ expected_status: b.status, expected_revision: b.revision });

export const closeBill = (b: Target, reason: string, confirm: string) =>
  send("POST", `/bills/${encodeURIComponent(b.id)}/close`, { ...expected(b), reason, confirm });
export const reopenBill = (b: Target, reason: string) =>
  send("POST", `/bills/${encodeURIComponent(b.id)}/reopen`, { ...expected(b), reason });
export const remindOwner = (venueId: string) => send("POST", `/venues/${encodeURIComponent(venueId)}/nudge`);
export const unlockSpots = (venueId: string, from: string, reason: string) =>
  send("POST", `/venues/${encodeURIComponent(venueId)}/unlock`, { billable_from: from, reason });
export const setVenueBilling = (venueId: string, enabled: boolean) =>
  send("PATCH", `/venues/${encodeURIComponent(venueId)}/settings`, { enabled });

/** Asking for the link is itself written to the audit log. */
export async function fetchAdminProofUrl(fileId: string): Promise<string | null> {
  try {
    const res = await authorizedFetch(`${BASE}/files/${encodeURIComponent(fileId)}/url`);
    if (!res.ok) return null;
    return ((await res.json()) as { url?: string }).url ?? null;
  } catch {
    return null;
  }
}

async function read<T>(path: string): Promise<T> {
  const res = await authorizedFetch(BASE + path);
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as T;
}

interface Lists {
  escalated: AdminBillRow[];
  cleared: AdminBillRow[];
  venues: AdminBillingVenues;
}

/** The three lists of the page. A failed refresh keeps what is on screen and says so. */
export function useAdminPayments() {
  const [data, setData] = useState<Lists | null>(null);
  const [error, setError] = useState("");

  const refetch = useCallback(async () => {
    try {
      const [escalated, cleared, venues] = await Promise.all([
        read<AdminBillRow[]>("/escalated"),
        read<AdminBillRow[]>("/cleared"),
        read<AdminBillingVenues>("/unbilled"),
      ]);
      setData({ escalated, cleared, venues });
      setError("");
    } catch {
      setError("Couldn't load payments. Check your connection and try again.");
    }
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  return { data, error, refetch };
}

/** One bill, re-read on demand. `id` null = nothing open. */
export function useAdminBill(id: string | null) {
  const [detail, setDetail] = useState<AdminBillDetail | null>(null);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    if (!id) return;
    try {
      setDetail(await read<AdminBillDetail>(`/bills/${encodeURIComponent(id)}`));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [id]);

  useEffect(() => {
    setDetail(null);
    setFailed(false);
    void reload();
  }, [reload]);

  return { detail, failed, reload };
}
