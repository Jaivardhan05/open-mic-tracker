"use client";

import { useCallback, useEffect, useState } from "react";

import type {
  ReservedBlockedSpots,
  ReservedComedian,
  ReservedList,
  ReservedListChange,
  ReservedSearchResult,
} from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";

export const VENUE_LIST_URL = "/api/owner/reserved";
export const showListUrl = (showId: string) => `/api/owner/reserved/shows/${showId}`;

async function errorOf(res: Response, fallback: string): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  return data?.error ?? fallback;
}

export async function searchComedian(
  email: string
): Promise<{ match: ReservedComedian | null } | { error: string }> {
  try {
    const res = await authorizedFetch("/api/owner/reserved/search", {
      method: "POST",
      body: JSON.stringify({ email }),
    });
    if (!res.ok) return { error: await errorOf(res, "Search failed") };
    return (await res.json()) as ReservedSearchResult;
  } catch {
    return { error: "Search failed" };
  }
}

export async function saveReservedList(
  url: string,
  change: ReservedListChange
): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await authorizedFetch(url, { method: "PUT", body: JSON.stringify(change) });
    if (!res.ok) return { success: false, error: await errorOf(res, "Couldn't save the list") };
    return { success: true };
  } catch {
    return { success: false, error: "Couldn't save the list" };
  }
}

interface Draft {
  allow_all: boolean;
  people: ReservedComedian[];
}

/**
 * A saved list plus the unsaved edits to it. `change` is null until something differs.
 * A null url means the list is not wanted yet, so nothing is read.
 */
export function useReservedDraft(url: string | null) {
  const [saved, setSaved] = useState<ReservedList | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!url) return;
    let cancelled = false;

    async function load(from: string) {
      try {
        const res = await authorizedFetch(from);
        if (!res.ok) {
          const message = await errorOf(res, "Couldn't load the list");
          if (!cancelled) setError(message);
          return;
        }
        const list = (await res.json()) as ReservedList;
        if (cancelled) return;
        setSaved(list);
        setDraft(null);
        setError("");
      } catch {
        if (!cancelled) setError("Couldn't load the list");
      }
    }

    void load(url);
    return () => {
      cancelled = true;
    };
  }, [url, version]);

  const current: Draft | null = draft ?? saved;
  const savedIds = new Set((saved?.people ?? []).map((p) => p.comedian_id));

  let change: ReservedListChange | null = null;
  if (saved && draft) {
    const keep = draft.people.filter((p) => savedIds.has(p.comedian_id)).map((p) => p.comedian_id);
    const add = draft.people.filter((p) => !savedIds.has(p.comedian_id)).map((p) => p.email);
    if (draft.allow_all !== saved.allow_all || add.length > 0 || keep.length !== saved.people.length) {
      change = { allow_all: draft.allow_all, keep, add };
    }
  }

  const edit = (next: (from: Draft) => Draft) => {
    if (current) setDraft(next(current));
  };

  return {
    list: current,
    error,
    change,
    setAllowAll: (allowAll: boolean) => edit((d) => ({ ...d, allow_all: allowAll })),
    add: (person: ReservedComedian) =>
      edit((d) =>
        d.people.some((p) => p.comedian_id === person.comedian_id) ? d : { ...d, people: [...d.people, person] }
      ),
    remove: (id: string) => edit((d) => ({ ...d, people: d.people.filter((p) => p.comedian_id !== id) })),
    reload: useCallback(() => setVersion((v) => v + 1), []),
  };
}

export type ReservedDraft = ReturnType<typeof useReservedDraft>;

/** The spots at a venue the signed-in comedian cannot apply for. `venueId` null = don't ask. */
export function useReservedBlocked(venueId: string | null) {
  const [blockedIds, setBlockedIds] = useState<string[]>([]);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!venueId) return;
    let cancelled = false;

    async function load(id: string) {
      try {
        const res = await authorizedFetch(`/api/me/reserved/venues/${encodeURIComponent(id)}`);
        if (!res.ok) return;
        const data = (await res.json()) as ReservedBlockedSpots;
        if (!cancelled) setBlockedIds(data.blocked_spot_ids);
      } catch {
        // No notice if this can't be read; applying is still refused by the server.
      }
    }

    void load(venueId);
    return () => {
      cancelled = true;
    };
  }, [venueId, version]);

  return { blocked: new Set(blockedIds), reload: useCallback(() => setVersion((v) => v + 1), []) };
}
