"use client";

import { useCallback, useEffect, useState } from "react";

import type {
  BillLineOwnerCancelCategory,
  BillingCoverageKind,
  OwnerBatchResponse,
  OwnerBillingSettingsView,
  OwnerCoveragePreview,
  OwnerSendBillsResult,
  OwnerUnbilledSummary,
} from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";
import { billingErrorMessage } from "@/components/venue-dashboard/billing/format";

export interface BillingActionResult<T = unknown> {
  success: boolean;
  /** The server's error code, e.g. "state_changed". */
  code?: string;
  /** A message safe to show the owner. */
  error?: string;
  data?: T;
  /** The raw error body, for details such as the flagged list. */
  body?: Record<string, unknown>;
}

async function call<T>(path: string, method: string, body?: unknown): Promise<BillingActionResult<T>> {
  try {
    const res = await authorizedFetch(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof json.code === "string" ? json.code : typeof json.error === "string" ? json.error : undefined;
      return { success: false, code, error: billingErrorMessage(code), body: json };
    }
    return { success: true, data: json as T };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : billingErrorMessage(undefined) };
  }
}

const BASE = "/api/owner/billing";

export function useOwnerBilling() {
  const [settings, setSettings] = useState<OwnerBillingSettingsView | null>(null);
  const [summary, setSummary] = useState<OwnerUnbilledSummary | null>(null);
  const [previews, setPreviews] = useState<OwnerCoveragePreview[]>([]);
  const [batchState, setBatchState] = useState<OwnerBatchResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const refetch = useCallback(async () => {
    const [s, u, b] = await Promise.all([
      call<OwnerBillingSettingsView>(`${BASE}/settings`, "GET"),
      call<{ summary: OwnerUnbilledSummary; previews: OwnerCoveragePreview[] }>(`${BASE}/unbilled`, "GET"),
      call<OwnerBatchResponse>(`${BASE}/batch`, "GET"),
    ]);
    // A venue-less or ambiguous account is not an error screen: the section just stays out of the way.
    if (s.success) setSettings(s.data ?? null);
    if (u.success) {
      setSummary(u.data?.summary ?? null);
      setPreviews(u.data?.previews ?? []);
    }
    if (b.success) setBatchState(b.data ?? null);
    setLoadError(s.success && u.success && b.success ? "" : (s.error ?? u.error ?? b.error ?? ""));
    setIsLoading(false);
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  /** A preview for a chosen date range (the week and all-unbilled previews come with `refetch`). */
  const previewRange = useCallback(async (from: string, to: string) => {
    const r = await call<{ summary: OwnerUnbilledSummary; previews: OwnerCoveragePreview[] }>(
      `${BASE}/unbilled?kind=range&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      "GET",
    );
    if (!r.success) return { success: false as const, error: r.error };
    const p = r.data?.previews.find((x) => x.kind === "range") ?? null;
    return { success: true as const, preview: p };
  }, []);

  /** Runs an action, then re-reads everything so the screen always shows the server's state. */
  const act = useCallback(
    async <T,>(path: string, method: string, body?: unknown): Promise<BillingActionResult<T>> => {
      const r = await call<T>(path, method, body);
      await refetch();
      return r;
    },
    [refetch],
  );

  const openBatch = (kind: BillingCoverageKind, range?: { from: string; to: string }) =>
    act(`${BASE}/batches`, "POST", kind === "range" ? { kind, from: range?.from, to: range?.to } : { kind });

  const discardBatch = (batchId: string) => act(`${BASE}/batches/${batchId}/discard`, "POST", {});

  const sendBills = (batchId: string, fingerprint: string, ackReview: boolean) =>
    act<OwnerSendBillsResult>(`${BASE}/batches/${batchId}/send`, "POST", {
      fingerprint,
      ack_review: ackReview,
    });

  const cancelLine = (lineId: string, category: BillLineOwnerCancelCategory, note: string, confirm: string) =>
    act(`${BASE}/lines/${lineId}/cancel`, "POST", { category, note, confirm });

  const restoreLine = (lineId: string) => act(`${BASE}/lines/${lineId}/restore`, "POST", {});

  const savePayee = (upiId: string, payeeName: string) =>
    act(`${BASE}/payee`, "PATCH", { upi_id: upiId, payee_name: payeeName, confirmed: true });

  const saveUtrRequired = (utrRequired: boolean) => act(`${BASE}/utr-setting`, "PATCH", { utr_required: utrRequired });

  const saveDueDays = (dueDays: number) => act(`${BASE}/due-days`, "PATCH", { due_days: dueDays });

  return {
    settings,
    summary,
    previews,
    batchState,
    isLoading,
    loadError,
    refetch,
    previewRange,
    openBatch,
    discardBatch,
    sendBills,
    cancelLine,
    restoreLine,
    savePayee,
    saveUtrRequired,
    saveDueDays,
  };
}

export type OwnerBilling = ReturnType<typeof useOwnerBilling>;
