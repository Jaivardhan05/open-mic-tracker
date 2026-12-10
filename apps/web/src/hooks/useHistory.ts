"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { HistoryEntry, PaymentHistory } from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";

export type HistorySide = "comedian" | "owner" | "admin";

export interface HistoryFilters {
  from: string;
  to: string;
  q: string;
  show: "all" | "paid" | "not_paid";
  /** Admin only; "" means every venue. */
  venueId: string;
}

const PATH: Record<HistorySide, string> = {
  comedian: "/api/me/history",
  owner: "/api/owner/billing/history",
  admin: "/api/admin/payments/history",
};
const SEARCH_DELAY_MS = 300;
const EXPORT_PAGE = 500;

async function read(side: HistorySide, f: HistoryFilters, offset: number, limit?: number): Promise<PaymentHistory> {
  const params = new URLSearchParams({ show: f.show, offset: String(offset) });
  if (f.from) params.set("from", f.from);
  if (f.to) params.set("to", f.to);
  if (f.q.trim()) params.set("q", f.q.trim());
  if (side === "admin" && f.venueId) params.set("venue_id", f.venueId);
  if (limit) params.set("limit", String(limit));
  const res = await authorizedFetch(`${PATH[side]}?${params}`);
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as PaymentHistory;
}

/** Every entry the filters match, for the download. */
export async function fetchAllHistory(side: HistorySide, filters: HistoryFilters): Promise<HistoryEntry[]> {
  const all: HistoryEntry[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page: PaymentHistory = await read(side, filters, offset, EXPORT_PAGE);
    all.push(...page.entries);
    offset = page.next_offset;
  }
  return all;
}

/** History for the current filters, a page at a time. Change `version` to re-read. */
export function useHistory(side: HistorySide, filters: HistoryFilters, version = 0) {
  const [data, setData] = useState<PaymentHistory | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState("");
  // Answers to an older set of filters are ignored.
  const request = useRef(0);
  const { from, to, q, show, venueId } = filters;
  const [search, setSearch] = useState(q);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(q), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    const mine = ++request.current;
    // What is on screen stays there until the new answer arrives.
    setError("");
    setIsLoadingMore(false);
    // A range that ends before it starts matches nothing; the screen says so itself.
    if (from && to && from > to) {
      setData(null);
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    read(side, { from, to, q: search, show, venueId }, 0)
      .then((d) => {
        if (request.current === mine) setData(d);
      })
      .catch(() => {
        if (request.current !== mine) return;
        // Old results would not match the filters now on screen.
        setData(null);
        setError("Couldn't load your history. Please try again.");
      })
      .finally(() => {
        if (request.current === mine) setIsLoading(false);
      });
  }, [side, from, to, search, show, venueId, version]);

  const loadMore = useCallback(async () => {
    if (!data || data.next_offset === null) return;
    const mine = request.current;
    setIsLoadingMore(true);
    setError("");
    try {
      const next = await read(side, { from, to, q: search, show, venueId }, data.next_offset);
      if (request.current === mine) setData({ ...next, entries: [...data.entries, ...next.entries] });
    } catch {
      if (request.current === mine) setError("Couldn't load more. Please try again.");
    } finally {
      if (request.current === mine) setIsLoadingMore(false);
    }
  }, [data, side, from, to, search, show, venueId]);

  return { data, isLoading, isLoadingMore, error, loadMore };
}
