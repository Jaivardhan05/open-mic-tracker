"use client";

import { useCallback, useEffect, useState } from "react";

import type { BillingNotification, ComedianBillDetail, ComedianBillView } from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";

/** Fired after something changes the comedian's billing state, so the Navbar dot can re-read. */
export const BILLING_CHANGED_EVENT = "openmic:billing-changed";

export function announceBillingChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(BILLING_CHANGED_EVENT));
}

/** The comedian's bills (never drafts). Re-reads when the tab regains focus. */
export function useMyBills() {
  const [bills, setBills] = useState<ComedianBillView[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState("");

  const refetch = useCallback(async () => {
    try {
      const res = await authorizedFetch("/api/me/bills");
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError("Couldn't load your bills. Please try again.");
      } else {
        setBills(Array.isArray(data) ? (data as ComedianBillView[]) : []);
        setError("");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load your bills.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refetch();
    const onFocus = () => void refetch();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refetch]);

  return { bills, isLoading, error, refetch };
}

/** One bill with its message thread. `null` means it could not be loaded (or is not theirs). */
export async function fetchBillDetail(id: string): Promise<ComedianBillDetail | null> {
  try {
    const res = await authorizedFetch(`/api/me/bills/${encodeURIComponent(id)}`);
    if (!res.ok) return null;
    return (await res.json()) as ComedianBillDetail;
  } catch {
    return null;
  }
}

/** The comedian's notices. Nothing here marks them read except `markAllRead`, which the button calls. */
export function useMyNotices() {
  const [notices, setNotices] = useState<BillingNotification[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const refetch = useCallback(async () => {
    try {
      const res = await authorizedFetch("/api/me/notifications");
      const data = await res.json().catch(() => null);
      if (res.ok && Array.isArray(data)) setNotices(data as BillingNotification[]);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  const markAllRead = useCallback(async (): Promise<{ success: boolean; error?: string }> => {
    try {
      const res = await authorizedFetch("/api/me/notifications/read", { method: "POST", body: JSON.stringify({}) });
      if (!res.ok) return { success: false, error: "Couldn't mark notices as read." };
      await refetch();
      announceBillingChanged();
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : "Couldn't mark notices as read." };
    }
  }, [refetch]);

  return { notices, isLoading, markAllRead, refetch };
}
