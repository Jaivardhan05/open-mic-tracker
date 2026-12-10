"use client";

import { useState } from "react";

import type { AdminBillRow } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";
import AccountsPanel from "@/components/admin/payments/AccountsPanel";
import AdminBillModal from "@/components/admin/payments/AdminBillModal";
import VenueBillingList from "@/components/admin/payments/VenueBillingList";
import { BILL_STATUS, reasonText } from "@/components/admin/payments/format";
import PaymentHistoryList from "@/components/payments/PaymentHistoryList";
import StatusBadge from "@/components/payments/StatusBadge";
import { formatRupees } from "@/components/venue-dashboard/billing/format";
import { useToast } from "@/context/ToastContext";
import { useAdminBill, useAdminPayments } from "@/hooks/useAdminPayments";

type Tab = "escalated" | "cleared" | "history" | "venues" | "accounts";

const EMPTY = "glass-panel rounded-2xl px-4 py-6 text-center font-[family-name:var(--font-cormorant)] text-xl italic text-zinc-400";

function BillList({ bills, empty, onOpen }: { bills: AdminBillRow[]; empty: string; onOpen: (id: string) => void }) {
  if (bills.length === 0) return <p className={EMPTY}>{empty}</p>;
  return (
    <ul className="grid gap-3">
      {bills.map((b) => {
        const status = BILL_STATUS[b.status] ?? { text: b.status, tone: "neutral" as const };
        return (
          <li key={b.id} className="glass-panel rounded-2xl p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="break-words font-semibold text-white">
                  {b.comedian_name} · {b.venue_name}
                </p>
                <p className="text-xs text-zinc-500">{b.bill_number}</p>
              </div>
              <p className="font-[family-name:var(--font-bebas)] text-2xl tracking-[0.04em] text-white">{formatRupees(b.amount_due_paise)}</p>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <StatusBadge text={status.text} tone={status.tone} />
              {b.reasons.map((r) => (
                <StatusBadge key={r} text={reasonText(r, b)} tone="amber" />
              ))}
            </div>
            {(b.close_reason ?? b.clear_reason) ? <p className="mt-2 break-words text-xs text-zinc-400">{b.close_reason ?? b.clear_reason}</p> : null}
            <CtaButton type="button" className="min-h-[44px]" onClick={() => onOpen(b.id)}>
              Open bill
            </CtaButton>
          </li>
        );
      })}
    </ul>
  );
}

export default function AdminPaymentsPage() {
  const { data, error, refetch } = useAdminPayments();
  const [tab, setTab] = useState<Tab>("escalated");
  const [openId, setOpenId] = useState<string | null>(null);
  const bill = useAdminBill(openId);
  // Bumped when History is opened and after a bill action, so it re-reads behind what it shows.
  const [version, setVersion] = useState(0);
  const { showToast } = useToast();

  const tabs: [Tab, string][] = [
    ["escalated", data ? `Escalated (${data.escalated.length})` : "Escalated"],
    ["cleared", "Cleared"],
    ["history", "History"],
    ["venues", "Venues"],
    ["accounts", "Accounts"],
  ];

  return (
    <>
      <section className="px-4 pt-10 md:px-6">
        <h1 className="font-[family-name:var(--font-bebas)] text-4xl uppercase tracking-[0.04em] text-white md:text-5xl">Payments</h1>
        <p className="mt-1 font-[family-name:var(--font-cormorant)] text-xl italic text-zinc-400">What is stuck, and who is waiting.</p>
      </section>

      <section className="px-4 pt-6 md:px-6">
        <div className="flex flex-wrap gap-6">
          {tabs.map(([key, label]) => (
            <CtaButton
              key={key}
              type="button"
              className="min-h-[44px]"
              active={tab === key}
              aria-pressed={tab === key}
              onClick={() => {
                setTab(key);
                if (key === "history" && tab !== "history") setVersion((v) => v + 1);
              }}
            >
              {label}
            </CtaButton>
          ))}
        </div>

        {error && tab !== "accounts" && tab !== "history" ? (
          <div className="glass-panel mt-4 flex flex-col items-start gap-3 rounded-2xl p-5">
            <p className="text-sm text-red-400">{error}</p>
            <CtaButton type="button" onClick={() => void refetch()}>
              Try again
            </CtaButton>
          </div>
        ) : null}

        <div className="mt-4">
          {/* Always mounted, so it is ready before the tab is pressed. The venue picker fills in
              once the venue list has loaded. */}
          <div hidden={tab !== "history"}>
            <PaymentHistoryList side="admin" venues={data?.venues.venues ?? []} version={version} onOpen={setOpenId} />
          </div>
          {tab === "history" ? null : tab === "accounts" ? (
            // Looks accounts up itself, so it doesn't wait for the bill lists.
            <AccountsPanel />
          ) : !data ? (
            error ? null : <p className="text-sm text-zinc-500">Loading…</p>
          ) : tab === "escalated" ? (
            <BillList bills={data.escalated} empty="Nothing is escalated." onOpen={setOpenId} />
          ) : tab === "cleared" ? (
            <BillList bills={data.cleared} empty="No bill has been cleared or closed yet." onOpen={setOpenId} />
          ) : (
            <VenueBillingList
              data={data.venues}
              onChanged={(message) => {
                if (message) showToast(message);
                void refetch();
              }}
            />
          )}
        </div>
      </section>

      {openId && bill.detail?.bill.id === openId ? (
        <AdminBillModal
          key={bill.detail.bill.id}
          detail={bill.detail}
          onRefresh={() => {
            void bill.reload();
            void refetch();
          }}
          onDone={(message) => {
            setOpenId(null);
            showToast(message);
            setVersion((v) => v + 1);
            void refetch();
          }}
          onClose={() => setOpenId(null)}
        />
      ) : openId ? (
        <ModalShell title="Bill" onClose={() => setOpenId(null)}>
          <p className="mt-3 text-sm text-zinc-400">{bill.failed ? "Couldn't load this bill." : "Loading…"}</p>
          <div className="mt-4">
            <CtaButton type="button" onClick={() => setOpenId(null)}>
              Go back
            </CtaButton>
          </div>
        </ModalShell>
      ) : null}
    </>
  );
}
