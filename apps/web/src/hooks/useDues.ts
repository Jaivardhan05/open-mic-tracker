import { useCallback, useEffect, useState } from "react";

import type { ComedianDuesStatus, DuesOverview } from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";

// The dues block. The server and the database decide; these screens only show and change settings.

export const OWNER_DUES = "/api/owner/billing/dues";
export const adminDues = (venueId: string) => `/api/admin/payments/venues/${encodeURIComponent(venueId)}/dues`;

const MESSAGES: Record<string, string> = {
  locked: "The admin has set this, so it can't be changed here.",
  invalid_reason: "Write a reason of 5 to 500 characters.",
  invalid_date: "Pick today or a later date.",
  not_found: "That could not be found. Check it and try again.",
  rate_limited: "Too many tries. Wait a minute and try again.",
};

export type DuesResult = { success: true } | { success: false; error: string; wouldBlock?: number };

export async function sendDues(path: string, method: "POST" | "PATCH", body?: Record<string, unknown>): Promise<DuesResult> {
  try {
    const res = await authorizedFetch(path, { method, body: body ? JSON.stringify(body) : undefined });
    if (res.ok) return { success: true };
    const answer = (await res.json().catch(() => null)) as { code?: string; would_block?: number } | null;
    return {
      success: false,
      error: MESSAGES[answer?.code ?? ""] ?? "Something went wrong. Please try again.",
      wouldBlock: answer?.code === "confirmation_required" ? answer.would_block : undefined,
    };
  } catch (err) {
    const expired = err instanceof Error && /session has expired/i.test(err.message);
    return { success: false, error: expired ? (err as Error).message : "Couldn't reach the server. Check again before you retry." };
  }
}

/** The switch and the people who owe, for the owner's venue or (admin) any venue. */
export function useDues(base: string) {
  const [data, setData] = useState<DuesOverview | null>(null);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    try {
      const res = await authorizedFetch(base);
      if (!res.ok) throw new Error(String(res.status));
      setData((await res.json()) as DuesOverview);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [base]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Sends one change, then re-reads whatever happened. */
  const change = useCallback(
    async (method: "POST" | "PATCH", suffix: string, body?: Record<string, unknown>) => {
      const result = await sendDues(base + suffix, method, body);
      await reload();
      return result;
    },
    [base, reload]
  );

  return { data, failed, reload, change };
}

/** Whether the signed-in comedian is blocked at a venue. `venueId` null = don't ask. */
export function useMyDuesStatus(venueId: string | null) {
  const [status, setStatus] = useState<ComedianDuesStatus | null>(null);

  const reload = useCallback(async () => {
    if (!venueId) return;
    try {
      const res = await authorizedFetch(`/api/me/dues-status?venue_id=${encodeURIComponent(venueId)}`);
      if (res.ok) setStatus((await res.json()) as ComedianDuesStatus);
    } catch {
      // No notice if this can't be read; applying is still refused by the server.
    }
  }, [venueId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { status, reload };
}
