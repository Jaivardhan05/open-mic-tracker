"use client";

import { useCallback, useEffect, useState } from "react";

import type { OwnerBillDetail, OwnerBillView, OwnerDecisionResponse } from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";

import { announceBillingChanged } from "./useMyBills";

export type DecisionResult =
  | { success: true }
  /** `stale` means the bill is no longer what the screen shows: re-read it. */
  | { success: false; error: string; stale?: boolean };

const BASE = "/api/owner/billing";
const MAYBE_DONE = "Couldn't reach the server. Press the button again: a decision is never recorded twice.";

const MESSAGES: Record<string, string> = {
  state_changed: "This bill changed while you were looking. It has been refreshed; please check it again.",
  amount_mismatch: "The amount received must equal the bill amount. If you received something else, reject and say so.",
  invalid_utr: "The UTR from your statement must be exactly 12 digits, or left empty.",
  utr_in_use: "That UTR is already on another bill at your venue. Check your statement again.",
  confirmation_required: "Tick the box to confirm you checked the money.",
  invalid_reason: "Write a reason of 5 to 500 characters.",
  not_found: "That bill could not be found. Refresh and try again.",
  rate_limited: "Too many tries. Wait a minute and try again.",
};

/** The owner's sent bills. Re-reads when the tab regains focus. */
export function useOwnerBills() {
  const [bills, setBills] = useState<OwnerBillView[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState("");

  const refetch = useCallback(async () => {
    try {
      const res = await authorizedFetch(`${BASE}/bills`);
      const data = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(data)) {
        setError("Couldn't load your bills. Please try again.");
      } else {
        setBills(data as OwnerBillView[]);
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

/** One bill with its submissions and messages. `null` means it could not be loaded. */
export async function fetchOwnerBillDetail(id: string): Promise<OwnerBillDetail | null> {
  try {
    const res = await authorizedFetch(`${BASE}/bills/${encodeURIComponent(id)}`);
    if (!res.ok) return null;
    return (await res.json()) as OwnerBillDetail;
  } catch {
    return null;
  }
}

async function decide(billId: string, action: "accept" | "reject", body: Record<string, unknown>): Promise<DecisionResult> {
  try {
    const res = await authorizedFetch(`${BASE}/bills/${encodeURIComponent(billId)}/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as (Partial<OwnerDecisionResponse> & { code?: string }) | null;
    if (res.ok) {
      announceBillingChanged();
      return { success: true };
    }
    const code = data?.code ?? "";
    if (res.status >= 500) return { success: false, error: MAYBE_DONE };
    return { success: false, error: MESSAGES[code] ?? "Something went wrong. Please try again.", stale: code === "state_changed" || code === "not_found" };
  } catch (err) {
    // An expired session says so itself; anything else is a request that may or may not have arrived.
    const expired = err instanceof Error && /session has expired/i.test(err.message);
    return { success: false, error: expired ? (err as Error).message : MAYBE_DONE };
  }
}

interface Target {
  billId: string;
  submissionId: string;
  revision: number;
}

const expected = (t: Target) => ({ submission_id: t.submissionId, expected_status: "submitted", expected_revision: t.revision });

export function acceptPayment(target: Target, amountReceivedPaise: number, verifiedUtr: string): Promise<DecisionResult> {
  return decide(target.billId, "accept", {
    ...expected(target),
    amount_received_paise: amountReceivedPaise,
    verified_utr: verifiedUtr || null,
    confirmed: true,
  });
}

export function rejectPayment(target: Target, reason: string): Promise<DecisionResult> {
  return decide(target.billId, "reject", { ...expected(target), reason });
}
