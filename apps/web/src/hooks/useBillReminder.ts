"use client";

import { useCallback, useEffect, useState } from "react";

import type { ComedianBillView } from "@repo/types";

const STORAGE_KEY = "openmic_bill_reminder_seen";

function entryOf(b: ComedianBillView): string {
  return `${b.id}:${b.status}`;
}

/**
 * The reminder modal rule: shown while at least one bill needs action AND that bill (in that
 * status) has not been dismissed in this browser session. A new bill, or a bill that becomes
 * `rejected`, is a new entry and so shows again. Once nothing needs action there is nothing to show.
 * It depends only on bill state, never on whether notices were marked read.
 */
export function useBillReminder(actionBills: ComedianBillView[], isLoading: boolean) {
  const [seen, setSeen] = useState<string[] | null>(null);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      setSeen(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
    } catch {
      setSeen([]);
    }
  }, []);

  const current = actionBills.map(entryOf);
  const show = seen !== null && !isLoading && current.some((e) => !seen.includes(e));

  const dismiss = useCallback(() => {
    const next = Array.from(new Set([...(seen ?? []), ...actionBills.map(entryOf)]));
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage unavailable: hide for now in memory only.
    }
    setSeen(next);
  }, [seen, actionBills]);

  return { show, dismiss };
}
