"use client";

import { useState } from "react";

import type { BillingNotification } from "@repo/types";

import CtaButton from "@/components/CtaButton";

interface NoticesStripProps {
  notices: BillingNotification[];
  onMarkAllRead: () => Promise<{ success: boolean; error?: string }>;
  /** Adds an "Open bill" button to every notice about a bill. */
  onOpenBill?: (billId: string) => void;
}

// Notices stay unread until the user presses "Mark all as read"; opening the page never
// marks anything. Title and body are plain text.
export default function NoticesStrip({ notices, onMarkAllRead, onOpenBill }: NoticesStripProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (notices.length === 0) return null;
  const unread = notices.filter((n) => n.read_at === null).length;

  async function handle() {
    setError("");
    setBusy(true);
    const r = await onMarkAllRead();
    setBusy(false);
    if (!r.success) setError(r.error ?? "Couldn't mark notices as read.");
  }

  return (
    <section aria-labelledby="notices-heading" className="glass-panel rounded-2xl p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="notices-heading" className="font-[family-name:var(--font-bebas)] text-2xl uppercase tracking-[0.04em] text-white">
          Notices {unread > 0 ? <span className="text-[#38bdf8]">({unread} new)</span> : null}
        </h2>
        <CtaButton type="button" className="min-h-[44px]" disabled={busy || unread === 0} onClick={handle}>
          {busy ? "Saving…" : "Mark all as read"}
        </CtaButton>
      </div>
      <ul className="mt-3 grid gap-2">
        {notices.map((n) => (
          <li key={n.id} className={`rounded-xl border p-3 text-sm ${n.read_at === null ? "border-[#38bdf8]/40 bg-[#38bdf8]/5" : "border-white/10"}`}>
            <p className="font-semibold text-white">{n.title}</p>
            {n.body ? <p className="mt-0.5 text-zinc-400">{n.body}</p> : null}
            {onOpenBill && n.bill_id ? (
              <div className="mt-1">
                <CtaButton type="button" className="min-h-[44px]" onClick={() => onOpenBill(n.bill_id as string)}>
                  Open bill
                </CtaButton>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {error ? <p className="mt-2 text-sm text-red-400">{error}</p> : null}
    </section>
  );
}
