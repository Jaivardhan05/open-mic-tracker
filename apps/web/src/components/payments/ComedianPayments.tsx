"use client";

import { useEffect, useMemo, useState } from "react";

import type { ComedianBillDetail } from "@repo/types";

import { announceBillingChanged, fetchBillDetail, useMyBills, useMyNotices } from "@/hooks/useMyBills";

import BillCard from "./BillCard";
import BillDetailSheet from "./BillDetailSheet";
import NoticesStrip from "./NoticesStrip";
import { isSettled } from "./format";

const SECTION = "font-[family-name:var(--font-bebas)] text-sm uppercase tracking-[0.12em] text-zinc-500";

// The comedian's side of /payments. Each bill is its own card (decision D1): there is no combined
// total and no grouping across venues. Proof of payment is submitted from a bill's detail sheet.
// The page renders this directly inside <main>, so the sheet is never inside a glass panel.
export default function ComedianPayments() {
  const { bills, isLoading, error, refetch } = useMyBills();
  const { notices, markAllRead } = useMyNotices();
  const [openId, setOpenId] = useState<string | null>(null);
  // `for` is the id that was asked for: a replaced bill's id answers with its latest revision.
  const [loaded, setLoaded] = useState<{ for: string; detail: ComedianBillDetail } | null>(null);
  const [detailError, setDetailError] = useState("");

  useEffect(() => {
    if (!openId) return;
    let cancelled = false;
    setLoaded(null);
    setDetailError("");
    void fetchBillDetail(openId).then((d) => {
      if (cancelled) return;
      if (d) setLoaded({ for: openId, detail: d });
      else {
        setDetailError("Couldn't open that bill. It may have changed. Please try again.");
        setOpenId(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [openId]);

  // After a submission (or when the bill turned out to have changed): re-read the open bill in
  // place, the list, and the Navbar dot.
  async function refreshOpenBill() {
    announceBillingChanged();
    void refetch();
    if (!openId) return;
    const next = await fetchBillDetail(openId);
    if (next) setLoaded((current) => (current && current.for === openId ? { for: openId, detail: next } : current));
    else {
      setDetailError("Couldn't refresh that bill. Please open it again.");
      setOpenId(null);
    }
  }

  const detail = loaded && loaded.for === openId ? loaded.detail : null;

  const { open, settled } = useMemo(() => {
    const o = bills
      .filter((b) => !isSettled(b))
      .sort((a, b) => {
        if (a.needs_action !== b.needs_action) return a.needs_action ? -1 : 1;
        return (a.due_at ?? "").localeCompare(b.due_at ?? "");
      });
    return { open: o, settled: bills.filter(isSettled) };
  }, [bills]);

  return (
    <>
      <div className="mx-auto max-w-3xl px-4 pt-10 md:px-6">
        <h1 className="font-[family-name:var(--font-bebas)] text-4xl uppercase tracking-[0.05em] text-white">Payments</h1>
        <p className="mt-1 text-sm text-zinc-400">Bills from venues for your spots. Each bill stands on its own.</p>

        <div className="mt-6 grid gap-6">
          <NoticesStrip notices={notices} onMarkAllRead={markAllRead} onOpenBill={setOpenId} />

          {isLoading ? <p className="text-sm text-zinc-500">Loading your bills…</p> : null}
          {error ? <p className="text-sm text-red-400">{error}</p> : null}
          {detailError ? <p className="text-sm text-red-400">{detailError}</p> : null}

          {!isLoading && !error && bills.length === 0 ? (
            <p className="glass-panel rounded-2xl p-5 text-sm text-zinc-400">
              You have no bills yet. They appear here when a venue sends you one.
            </p>
          ) : null}

          {open.length > 0 ? (
            <div className="grid gap-3">
              <p className={SECTION}>Open bills</p>
              {open.map((b) => (
                <BillCard key={b.id} bill={b} onOpen={setOpenId} />
              ))}
            </div>
          ) : null}

          {settled.length > 0 ? (
            <div className="grid gap-3">
              <p className={SECTION}>Settled</p>
              {settled.map((b) => (
                <BillCard key={b.id} bill={b} onOpen={setOpenId} />
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {/* Inside <main>, not a direct child of .layout-root: globals.css forces position: relative on
          every direct child of .layout-root, which turns this fixed overlay into a block in the page
          flow. Also outside any glass panel (its backdrop-filter would clip the overlay). */}
      {detail ? (
        <BillDetailSheet
          bill={detail.bill}
          thread={detail.thread}
          submissions={detail.submissions}
          changes={detail.changes}
          review={detail.review}
          onRefresh={() => void refreshOpenBill()}
          onClose={() => setOpenId(null)}
        />
      ) : null}
    </>
  );
}
