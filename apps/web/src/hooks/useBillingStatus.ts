"use client";

import { useCallback, useEffect, useState } from "react";

import type { ComedianBillingStatus } from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";

import { BILLING_CHANGED_EVENT } from "./useMyBills";

/**
 * The Navbar dot. Only comedians are asked. The dot is lit while a bill needs action (`sent` or
 * `rejected`) OR a notice is unread, so it never depends on the read state alone.
 */
export function useBillingStatus(enabled: boolean, routeKey: string) {
  const [status, setStatus] = useState<ComedianBillingStatus | null>(null);

  const refetch = useCallback(async () => {
    if (!enabled) return;
    try {
      const res = await authorizedFetch("/api/me/billing-status");
      if (res.ok) setStatus((await res.json()) as ComedianBillingStatus);
    } catch {
      // A failed read leaves the previous dot state; the Navbar must never break on this.
    }
  }, [enabled]);

  useEffect(() => {
    void refetch();
  }, [refetch, routeKey]);

  useEffect(() => {
    if (!enabled) return;
    const onChange = () => void refetch();
    window.addEventListener("focus", onChange);
    window.addEventListener(BILLING_CHANGED_EVENT, onChange);
    return () => {
      window.removeEventListener("focus", onChange);
      window.removeEventListener(BILLING_CHANGED_EVENT, onChange);
    };
  }, [enabled, refetch]);

  const dot = enabled && status !== null && (status.action_needed > 0 || status.unread_notices > 0);
  return { status, dot };
}
