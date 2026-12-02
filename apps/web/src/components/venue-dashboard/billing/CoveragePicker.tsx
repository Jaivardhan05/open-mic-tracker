"use client";

import { useEffect, useState } from "react";

import type { BillingCoverageKind, OwnerCoveragePreview, OwnerUnbilledSummary } from "@repo/types";

import CtaButton from "@/components/CtaButton";

import { formatRange, formatRupees } from "./format";

interface CoveragePickerProps {
  summary: OwnerUnbilledSummary | null;
  previews: OwnerCoveragePreview[];
  onPreviewRange: (from: string, to: string) => Promise<{ success: boolean; preview?: OwnerCoveragePreview | null; error?: string }>;
  onOpen: (kind: BillingCoverageKind, range?: { from: string; to: string }) => Promise<{ success: boolean; error?: string }>;
}

const CHOICES: { kind: BillingCoverageKind; title: string; hint: string }[] = [
  { kind: "week", title: "Last week", hint: "Monday to Sunday, last week" },
  { kind: "all_unbilled", title: "All unbilled up to now", hint: "Every finished show that hasn't been billed" },
  { kind: "range", title: "Pick dates", hint: "Choose a start and an end date" },
];

function todayYmd(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

function PreviewLine({ p }: { p: OwnerCoveragePreview | undefined | null }) {
  if (!p) return <p className="mt-2 text-sm text-zinc-500">Checking…</p>;
  if (p.comedians === 0) {
    return (
      <p className="mt-2 text-sm text-zinc-500">
        Nothing to bill
        {p.unpriced_spots > 0 ? ` (${p.unpriced_spots} spot${p.unpriced_spots === 1 ? "" : "s"} have no price set)` : ""}.
      </p>
    );
  }
  return (
    <p className="mt-2 text-sm text-zinc-200">
      <span className="font-bold text-white">{p.comedians}</span> comedian{p.comedians === 1 ? "" : "s"},{" "}
      <span className="font-bold text-white">{p.spots}</span> spot{p.spots === 1 ? "" : "s"},{" "}
      <span className="font-bold text-white">{formatRupees(p.total_paise)}</span>
    </p>
  );
}

// The three ways to choose what a bill covers. Every choice shows its count and total BEFORE
// anything is created. The server computes the dates for the first two; only "Pick dates" sends any.
export default function CoveragePicker({ summary, previews, onPreviewRange, onOpen }: CoveragePickerProps) {
  const [choice, setChoice] = useState<BillingCoverageKind>("week");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [rangePreview, setRangePreview] = useState<OwnerCoveragePreview | null | undefined>(undefined);
  const [rangeError, setRangeError] = useState("");
  const [isOpening, setIsOpening] = useState(false);
  const [error, setError] = useState("");

  const today = todayYmd();
  const rangeValid = Boolean(from && to && from <= to && to <= today);

  useEffect(() => {
    setRangePreview(undefined);
    setRangeError("");
    if (!rangeValid) return;
    let cancelled = false;
    void onPreviewRange(from, to).then((r) => {
      if (cancelled) return;
      if (r.success) setRangePreview(r.preview ?? null);
      else setRangeError(r.error ?? "Couldn't check that range.");
    });
    return () => {
      cancelled = true;
    };
  }, [from, to, rangeValid, onPreviewRange]);

  const selected = choice === "range" ? rangePreview : previews.find((p) => p.kind === choice);
  const canOpen = !isOpening && (choice === "range" ? rangeValid : true) && (selected?.comedians ?? 0) > 0;

  async function handleOpen() {
    setError("");
    setIsOpening(true);
    const r = await onOpen(choice, choice === "range" ? { from, to } : undefined);
    setIsOpening(false);
    if (!r.success) setError(r.error ?? "Couldn't open the batch.");
  }

  return (
    <div>
      <p className="text-sm text-zinc-400">Choose what these bills should cover. You review everything before anything is sent.</p>

      <div role="radiogroup" aria-label="What the bills cover" className="mt-4 grid gap-3 md:grid-cols-3">
        {CHOICES.map((c) => {
          const active = choice === c.kind;
          const p = c.kind === "range" ? rangePreview : previews.find((x) => x.kind === c.kind);
          return (
            <div
              key={c.kind}
              role="radio"
              aria-checked={active}
              tabIndex={0}
              onClick={() => setChoice(c.kind)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setChoice(c.kind);
                }
              }}
              className={`cursor-pointer rounded-xl border p-4 outline-none transition-colors ${
                active ? "border-[#38bdf8] bg-white/[0.06]" : "border-white/10 bg-white/[0.02] hover:border-white/25"
              }`}
            >
              <p className="font-[family-name:var(--font-bebas)] text-lg uppercase tracking-[0.06em] text-white">{c.title}</p>
              <p className="text-xs text-zinc-500">
                {c.kind === "week" && p ? formatRange(p.from, p.to) : c.hint}
              </p>

              {c.kind === "range" ? (
                <div className="mt-3 flex flex-wrap gap-2" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="date"
                    aria-label="From date"
                    value={from}
                    max={today}
                    onFocus={() => setChoice("range")}
                    onChange={(e) => setFrom(e.target.value)}
                    className="min-h-[44px] rounded-xl border border-white/15 bg-zinc-900/80 px-3 text-sm text-white outline-none focus:border-[#38bdf8]"
                  />
                  <input
                    type="date"
                    aria-label="To date"
                    value={to}
                    max={today}
                    onFocus={() => setChoice("range")}
                    onChange={(e) => setTo(e.target.value)}
                    className="min-h-[44px] rounded-xl border border-white/15 bg-zinc-900/80 px-3 text-sm text-white outline-none focus:border-[#38bdf8]"
                  />
                </div>
              ) : null}

              {c.kind === "range" && !rangeValid ? (
                <p className="mt-2 text-sm text-zinc-500">
                  {from && to ? "The end date can't be before the start or after today." : "Pick both dates to see the total."}
                </p>
              ) : (
                <PreviewLine p={p} />
              )}
            </div>
          );
        })}
      </div>

      {summary?.held && summary.held.length > 0 ? (
        <p className="mt-3 text-sm text-amber-300">
          {summary.held.length} comedian{summary.held.length === 1 ? "" : "s"} will be held back when you send:{" "}
          {summary.held.map((h) => h.comedian_name).join(", ")} (too many open bills, or a bill is with the admin). Their spots
          stay unbilled for your next batch.
        </p>
      ) : null}
      {summary?.unpriced_spots ? (
        <p className="mt-2 text-sm text-zinc-500">
          {summary.unpriced_spots} accepted spot{summary.unpriced_spots === 1 ? "" : "s"} ha{summary.unpriced_spots === 1 ? "s" : "ve"} no
          price and can&apos;t be billed.
        </p>
      ) : null}
      {rangeError ? <p className="mt-2 text-sm text-red-400">{rangeError}</p> : null}
      {error ? <p className="mt-2 text-sm text-red-400">{error}</p> : null}

      <div className="mt-4">
        <CtaButton type="button" disabled={!canOpen} onClick={handleOpen}>
          {isOpening ? "Creating…" : "Create bills for review"}
        </CtaButton>
      </div>
    </div>
  );
}
