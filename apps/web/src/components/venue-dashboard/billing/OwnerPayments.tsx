"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { OwnerBillDetail, OwnerBillView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import NoticesStrip from "@/components/payments/NoticesStrip";
import PaymentHistoryList from "@/components/payments/PaymentHistoryList";
import { useToast } from "@/context/ToastContext";
import { useMyNotices } from "@/hooks/useMyBills";
import { fetchOwnerBillDetail, useOwnerBills } from "@/hooks/useOwnerPayments";

import OwnerBillCard from "./OwnerBillCard";
import PaymentVerifyModal from "./PaymentVerifyModal";

const SECTION = "font-[family-name:var(--font-bebas)] text-sm uppercase tracking-[0.12em] text-zinc-500";
const AWAITING: OwnerBillView["status"][] = ["sent", "rejected"];

// The venue owner's side of /payments: the bills they sent, payments waiting for their check first.
// Making and sending bills stays in the Billing section on /home. The page renders this directly
// inside <main>, so the pop-up is never inside a glass panel.
export default function OwnerPayments() {
  const { bills, isLoading, error, refetch } = useOwnerBills();
  const { notices, markAllRead, refetch: refetchNotices } = useMyNotices();
  const { showToast } = useToast();
  const [openId, setOpenId] = useState<string | null>(null);
  const [tab, setTab] = useState<"bills" | "history">("bills");
  // Bumped each time History is opened, so it re-reads behind what it already shows.
  const [historyVisit, setHistoryVisit] = useState(0);
  // `for` is the id that was asked for: a replaced bill's id answers with its latest revision.
  const [loaded, setLoaded] = useState<{ for: string; detail: OwnerBillDetail } | null>(null);
  const [detailError, setDetailError] = useState("");
  const openIdRef = useRef(openId);
  openIdRef.current = openId;

  const loadDetail = useCallback(async (id: string) => {
    const next = await fetchOwnerBillDetail(id);
    // The owner may have closed it, or opened another, while this was loading.
    if (openIdRef.current !== id) return;
    if (next) setLoaded({ for: id, detail: next });
    else {
      setDetailError("Couldn't open that bill. It may have changed. Please try again.");
      setOpenId(null);
    }
  }, []);

  useEffect(() => {
    if (!openId) return;
    setLoaded(null);
    setDetailError("");
    void loadDetail(openId);
  }, [openId, loadDetail]);

  const groups = useMemo(() => {
    const waiting = bills
      .filter((b) => b.status === "submitted")
      .sort((a, b) => (a.waiting_since ?? "").localeCompare(b.waiting_since ?? ""));
    const awaiting = bills.filter((b) => AWAITING.includes(b.status)).sort((a, b) => (a.due_at ?? "").localeCompare(b.due_at ?? ""));
    const reviews = bills.filter((b) => b.status === "review_requested").sort((a, b) => (a.due_at ?? "").localeCompare(b.due_at ?? ""));
    // Finished bills are in History.
    return [
      { title: "Waiting for your check", list: waiting },
      { title: "Waiting for your reply", list: reviews },
      { title: "Awaiting payment", list: awaiting },
    ];
  }, [bills]);

  const detail = loaded && loaded.for === openId ? loaded.detail : null;

  function refresh() {
    void refetch();
    void refetchNotices();
    if (openIdRef.current) void loadDetail(openIdRef.current);
  }

  return (
    <>
      <div className="mx-auto max-w-3xl px-4 pt-10 md:px-6">
        <h1 className="font-[family-name:var(--font-bebas)] text-4xl uppercase tracking-[0.05em] text-white">Payments</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Bills you sent. Comedians pay you directly; check the money in your own account before you accept. New bills are made in
          Billing on your home page.
        </p>

        <div className="mt-4 flex flex-wrap gap-6">
          {(["bills", "history"] as const).map((key) => (
            <CtaButton
              key={key}
              type="button"
              className="min-h-[44px]"
              active={tab === key}
              aria-pressed={tab === key}
              onClick={() => {
                setTab(key);
                if (key === "history" && tab !== "history") setHistoryVisit((v) => v + 1);
              }}
            >
              {key === "bills" ? "Open bills" : "History"}
            </CtaButton>
          ))}
        </div>

        <div className="mt-4 grid gap-6">
          <NoticesStrip notices={notices} onMarkAllRead={markAllRead} onOpenBill={setOpenId} />

          {detailError ? <p className="text-sm text-red-400">{detailError}</p> : null}

          {/* Always mounted, so it is ready before the tab is pressed. */}
          <div hidden={tab !== "history"}>
            <PaymentHistoryList side="owner" version={historyVisit} onOpen={setOpenId} />
          </div>

          {tab === "bills" ? (
            <>
              {isLoading ? <p className="text-sm text-zinc-500">Loading your bills…</p> : null}
              {error ? <p className="text-sm text-red-400">{error}</p> : null}

              {!isLoading && !error && groups.every((g) => g.list.length === 0) ? (
                <p className="glass-panel rounded-2xl p-5 text-sm text-zinc-400">
                  {bills.length === 0 ? "You haven’t sent any bills yet." : "No open bills. Finished ones are in History."}
                </p>
              ) : null}

              {groups.map((g) =>
                g.list.length > 0 ? (
                  <div key={g.title} className="grid gap-3">
                    <p className={SECTION}>
                      {g.title} ({g.list.length})
                    </p>
                    {g.list.map((b) => (
                      <OwnerBillCard key={b.id} bill={b} onOpen={setOpenId} />
                    ))}
                  </div>
                ) : null,
              )}
            </>
          ) : null}
        </div>
      </div>

      {detail ? (
        <PaymentVerifyModal
          detail={detail}
          onRefresh={refresh}
          onUpdated={(message) => {
            showToast(message);
            refresh();
          }}
          onDecided={(message) => {
            setOpenId(null);
            showToast(message);
            void refetch();
            void refetchNotices();
          }}
          onClose={() => setOpenId(null)}
        />
      ) : null}
    </>
  );
}
