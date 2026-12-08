"use client";

import { useCallback, useEffect, useState } from "react";

import type { ComedianBillingStatus, OwnerBillingStatus } from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";
import type { AuthUser } from "@/lib/auth";

import { BILLING_CHANGED_EVENT } from "./useMyBills";

type Role = AuthUser["role"];

const ENDPOINT: Partial<Record<Role, string>> = {
  comedian: "/api/me/billing-status",
  venue_producer: "/api/owner/billing/status",
};

/**
 * The Navbar dot, for comedians and venue owners (nobody else is asked). It is lit while there is
 * something to do (a comedian's bill is `sent` or `rejected`; an owner has a payment waiting for a
 * decision or a review request to answer) OR a notice is unread, so it never depends on the read state alone.
 */
export function useBillingStatus(role: Role | undefined, routeKey: string) {
  const [state, setState] = useState<{ role: Role; lit: boolean } | null>(null);
  const endpoint = role ? ENDPOINT[role] : undefined;

  const refetch = useCallback(async () => {
    if (!role || !endpoint) return;
    try {
      const res = await authorizedFetch(endpoint);
      if (!res.ok) return;
      const data = (await res.json()) as Partial<ComedianBillingStatus & OwnerBillingStatus>;
      const todo = data.action_needed ?? (data.waiting ?? 0) + (data.reviews ?? 0);
      setState({ role, lit: todo > 0 || (data.unread_notices ?? 0) > 0 });
    } catch {
      // A failed read leaves the previous dot state; the Navbar must never break on this.
    }
  }, [role, endpoint]);

  useEffect(() => {
    void refetch();
  }, [refetch, routeKey]);

  useEffect(() => {
    if (!endpoint) return;
    const onChange = () => void refetch();
    window.addEventListener("focus", onChange);
    window.addEventListener(BILLING_CHANGED_EVENT, onChange);
    return () => {
      window.removeEventListener("focus", onChange);
      window.removeEventListener(BILLING_CHANGED_EVENT, onChange);
    };
  }, [endpoint, refetch]);

  // Only the answer for the signed-in role counts (an account switch must not carry a dot over).
  return { dot: state !== null && state.role === role && state.lit };
}
