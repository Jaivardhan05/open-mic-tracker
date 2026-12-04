"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { OwnerBillDetail, OwnerBillView } from "@repo/types";

import NoticesStrip from "@/components/payments/NoticesStrip";
import { useToast } from "@/context/ToastContext";
import { useMyNotices } from "@/hooks/useMyBills";
import { fetchOwnerBillDetail, useOwnerBills } from "@/hooks/useOwnerPayments";

import OwnerBillCard from "./OwnerBillCard";
import PaymentVerifyModal from "./PaymentVerifyModal";

const SECTION = "font-[family-name:var(--font-bebas)] text-sm uppercase tracking-[0.12em] text-zinc-500";
const AWAITING: OwnerBillView["status"][] = ["sent", "rejected", "review_requested"];

// The venue owner's side of /payments: the bills they sent, payments waiting for their check first.
// Making and sending bills stays in the Billing section on /home. The page renders this directly
// inside <main>, so the pop-up is never inside a glass panel.
export default function OwnerPayments() {
  const { bills, isLoading, error, refetch } = useOwnerBills();
  const { notices, markAllRead, refetch: refetchNotices } = useMyNotices();
  const { showToast } = useToast();
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<OwnerBillDetail | null>(null);
  const [detailError, setDetailError] = useState("");
  const openIdRef = useRef(openId);
  openIdRef.current = openId;

  const loadDetail = useCallback(async (id: string) => {
    const next = await fetchOwnerBillDetail(id);
    // The owner may have closed it, or opened another, while this was loading.
    if (openIdRef.current !== id) return;
    if (next) setDetail(next);
    else {
      setDetailError("Couldn't open that bill. It may have changed. Please try again.");
      setOpenId(null);
    }
  }, []);

  useEffect(() => {
    if (!openId) return;
    setDetail(null);
    setDetailError("");
    void loadDetail(openId);
  }, [openId, loadDetail]);

  const groups = useMemo(() => {
    const waiting = bills
      .filter((b) => b.status === "submitted")
      .sort((a, b) => (a.waiting_since ?? "").localeCompare(b.waiting_since ?? ""));
    const awaiting = bills.filter((b) => AWAITING.includes(b.status)).sort((a, b) => (a.due_at ?? "").localeCompare(b.due_at ?? ""));
    const settled = bills.filter((b) => b.status !== "submitted" && !AWAITING.includes(b.status));
    return [
      { title: "Waiting for your check", list: waiting },
      { title: "Awaiting payment", list: awaiting },
      { title: "Settled", list: settled },
    ];
  }, [bills]);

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

        <div className="mt-6 grid gap-6">
          <NoticesStrip notices={notices} onMarkAllRead={markAllRead} onOpenBill={setOpenId} />

          {isLoading ? <p className="text-sm text-zinc-500">Loading your bills…</p> : null}
          {error ? <p className="text-sm text-red-400">{error}</p> : null}
          {detailError ? <p className="text-sm text-red-400">{detailError}</p> : null}

          {!isLoading && !error && bills.length === 0 ? (
            <p className="glass-panel rounded-2xl p-5 text-sm text-zinc-400">
              You haven&apos;t sent any bills yet.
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
        </div>
      </div>

      {openId && detail && detail.bill.id === openId ? (
        <PaymentVerifyModal
          detail={detail}
          onRefresh={refresh}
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
