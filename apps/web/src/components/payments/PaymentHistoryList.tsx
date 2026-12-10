"use client";

import { useState } from "react";

import type { HistoryEntry } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import { formatRupees } from "@/components/venue-dashboard/billing/format";
import { fetchAllHistory, useHistory, type HistoryFilters, type HistorySide } from "@/hooks/useHistory";

import { OUTCOME_TEXT, downloadCsv, historyCsv } from "./historyCsv";

const INPUT =
  "mt-1 min-h-[44px] w-full rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 text-sm text-white outline-none focus:border-[#38bdf8]/70";
const SECTION = "font-[family-name:var(--font-bebas)] text-sm uppercase tracking-[0.12em] text-zinc-500";
const IST = "Asia/Kolkata";

const SHOW: [HistoryFilters["show"], string][] = [
  ["all", "All"],
  ["paid", "Paid"],
  ["not_paid", "Not paid"],
];

const monthKey = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: IST }).slice(0, 7);
const monthName = (key: string) =>
  new Date(`${key}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const day = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: IST });

interface PaymentHistoryListProps {
  side: HistorySide;
  onOpen: (billId: string) => void;
  /** Admin only: the venues to pick from. */
  venues?: { venue_id: string; name: string }[];
  /** Change it to re-read, e.g. after a bill was reopened. */
  version?: number;
}

// Finished bills, newest first, grouped by month. Used by the comedian, the venue owner and the
// admin; what each may see is decided by the API.
export default function PaymentHistoryList({ side, onOpen, venues, version }: PaymentHistoryListProps) {
  const [filters, setFilters] = useState<HistoryFilters>({ from: "", to: "", q: "", show: "all", venueId: "" });
  const { data, isLoading, isLoadingMore, error, loadMore } = useHistory(side, filters, version);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const set = (patch: Partial<HistoryFilters>) => setFilters((f) => ({ ...f, ...patch }));

  const backwards = !!filters.from && !!filters.to && filters.from > filters.to;
  const filtered = !!(filters.from || filters.to || filters.q.trim() || filters.show !== "all" || filters.venueId);
  const searchLabel = side === "comedian" ? "Venue name" : side === "owner" ? "Comedian name" : "Comedian or venue";

  async function download() {
    setDownloading(true);
    setDownloadError("");
    try {
      const entries = await fetchAllHistory(side, filters);
      downloadCsv(`payment-history-${new Date().toLocaleDateString("en-CA", { timeZone: IST })}.csv`, historyCsv(entries));
    } catch {
      setDownloadError("Couldn't make the download. Please try again.");
    } finally {
      setDownloading(false);
    }
  }

  const groups: { month: string; entries: HistoryEntry[] }[] = [];
  for (const e of data?.entries ?? []) {
    const month = monthKey(e.settled_at);
    const last = groups[groups.length - 1];
    if (last?.month === month) last.entries.push(e);
    else groups.push({ month, entries: [e] });
  }
  const monthTotal = new Map(data?.months.map((m) => [m.month, m.paid_paise]));

  return (
    <div className="grid gap-4">
      <div className="glass-panel rounded-2xl p-4">
        {venues ? (
          <label className="mb-3 block text-sm text-zinc-200">
            Venue
            <select className={INPUT} value={filters.venueId} onChange={(e) => set({ venueId: e.target.value })}>
              <option value="" className="bg-zinc-900">
                All venues
              </option>
              {venues.map((v) => (
                <option key={v.venue_id} value={v.venue_id} className="bg-zinc-900">
                  {v.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <div className="grid grid-cols-2 gap-3">
          <label className="block min-w-0 text-sm text-zinc-200">
            From
            <input type="date" className={`${INPUT} [color-scheme:dark]`} value={filters.from} onChange={(e) => set({ from: e.target.value })} />
          </label>
          <label className="block min-w-0 text-sm text-zinc-200">
            To
            <input type="date" className={`${INPUT} [color-scheme:dark]`} value={filters.to} onChange={(e) => set({ to: e.target.value })} />
          </label>
        </div>
        <label className="mt-3 block text-sm text-zinc-200">
          {searchLabel}
          <input type="search" className={INPUT} maxLength={100} value={filters.q} onChange={(e) => set({ q: e.target.value })} />
        </label>
        <div className="mt-2 flex flex-wrap gap-6">
          {SHOW.map(([key, label]) => (
            <CtaButton key={key} type="button" className="min-h-[44px]" active={filters.show === key} aria-pressed={filters.show === key} onClick={() => set({ show: key })}>
              {label}
            </CtaButton>
          ))}
        </div>
      </div>

      {backwards ? <p className="text-sm text-amber-200">The &ldquo;From&rdquo; date is after the &ldquo;To&rdquo; date.</p> : null}
      {isLoading && !data ? <p className="text-sm text-zinc-500">Loading history…</p> : null}
      {error ? (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      ) : null}

      {data && data.count === 0 ? (
        <p className="glass-panel rounded-2xl p-5 text-sm text-zinc-400">
          {filtered ? "Nothing matches those filters." : "No finished bills yet. They appear here once a bill is paid or closed."}
        </p>
      ) : null}

      {data && data.count > 0 ? (
        // Dimmed while a newer answer is on its way.
        <div className={`grid gap-4 transition-opacity ${isLoading ? "opacity-60" : ""}`} aria-busy={isLoading}>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className={SECTION}>{side === "comedian" ? "Total paid" : "Total received"}</p>
              <p className="font-[family-name:var(--font-bebas)] text-4xl tracking-[0.04em] text-white">{formatRupees(data.paid_paise)}</p>
              <p className="text-xs text-zinc-500">
                {data.paid_count} paid · {data.count} bill{data.count === 1 ? "" : "s"} in all
              </p>
            </div>
            <CtaButton type="button" className="min-h-[44px]" disabled={downloading} onClick={() => void download()}>
              {downloading ? "Preparing…" : "Download CSV"}
            </CtaButton>
          </div>
          {downloadError ? (
            <p role="alert" className="text-sm text-red-400">
              {downloadError}
            </p>
          ) : null}

          {groups.map((g) => (
            <div key={g.month}>
              <div className="flex items-baseline justify-between gap-3">
                <p className={SECTION}>{monthName(g.month)}</p>
                <p className={SECTION}>{formatRupees(monthTotal.get(g.month) ?? 0)}</p>
              </div>
              <ul className="glass-panel mt-2 divide-y divide-white/10 rounded-2xl px-2">
                {g.entries.map((e) => {
                  const paid = e.outcome === "paid_upi" || e.outcome === "received_outside";
                  return (
                    <li key={e.bill_id}>
                      <button
                        type="button"
                        className="flex min-h-[56px] w-full items-center justify-between gap-3 rounded-lg px-2 py-3 text-left transition-colors hover:bg-white/[0.06]"
                        onClick={() => onOpen(e.bill_id)}
                      >
                        <span className="min-w-0">
                          <span className="block break-words text-sm font-semibold text-white">
                            {side === "comedian" ? e.venue_name : side === "owner" ? e.comedian_name : `${e.comedian_name} · ${e.venue_name}`}
                          </span>
                          <span className="block break-words text-xs text-zinc-400">
                            {day(e.settled_at)} · {OUTCOME_TEXT[e.outcome]}
                            {e.utr ? ` · UTR ${e.utr}` : ""}
                          </span>
                          <span className="block text-xs text-zinc-600">{e.bill_number}</span>
                        </span>
                        <span
                          className={`flex-shrink-0 font-[family-name:var(--font-bebas)] text-2xl tracking-[0.04em] ${paid ? "text-white" : "text-zinc-500 line-through"}`}
                        >
                          {formatRupees(e.amount_paise)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}

          {data.next_offset !== null ? (
            <div>
              <CtaButton type="button" className="min-h-[44px]" disabled={isLoadingMore || isLoading} onClick={() => void loadMore()}>
                {isLoadingMore ? "Loading…" : "Show older"}
              </CtaButton>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
