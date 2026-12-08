"use client";

import { useState } from "react";

import type { BillingNotification, ComedianBillMessageView, ComedianBillView } from "@repo/types";

import BillCard from "@/components/payments/BillCard";
import BillDetailSheet from "@/components/payments/BillDetailSheet";
import HomeBillsCard from "@/components/payments/HomeBillsCard";
import NoticesStrip from "@/components/payments/NoticesStrip";
import ReminderModal from "@/components/payments/ReminderModal";
import { isSettled } from "@/components/payments/format";

// Step 4a: the comedian's payment screens on FAKE data, for design review only. No API calls.
// Dev-only; remove at Step 11 with debug-spot-card-preview.

function line(id: string, date: string, type: string, label: string, amount: number) {
  return { id, show_date: date, start_time: "20:00:00", end_time: "20:15:00", spot_type: type, label, amount_paise: amount };
}

const BASE = {
  sent_at: "2026-12-03T10:00:00Z",
  utr_required: false,
  with_admin: false,
  escalated: false,
  revision: 1,
};

const DUE_SOON: ComedianBillView = {
  ...BASE,
  id: "b1",
  bill_number: "B-000101",
  venue_name: "Example Venue A",
  status: "sent",
  amount_due_paise: 15000,
  due_at: "2026-12-10T18:29:59Z",
  covers_from: "2026-12-03",
  covers_to: "2026-12-03",
  payee_upi_id: "example.a@fakebank",
  payee_name: "Example A Owner",
  lines: [line("l1", "2026-12-03", "busking", "Busking spot", 15000)],
  days_left: 2,
  overdue: false,
  due_soon: true,
  needs_action: true,
};

const LATER: ComedianBillView = {
  ...DUE_SOON,
  id: "b2",
  bill_number: "B-000102",
  venue_name: "Example Venue B",
  amount_due_paise: 20000,
  utr_required: true,
  payee_upi_id: "example.b@fakebank",
  payee_name: "Example B Owner",
  lines: [line("l2", "2026-12-03", "non_busking", "Non-busking spot", 20000)],
  days_left: 7,
  due_soon: false,
};

const OVERDUE_REJECTED: ComedianBillView = {
  ...DUE_SOON,
  id: "b3",
  bill_number: "B-000103",
  venue_name: "Example Venue C",
  status: "rejected",
  amount_due_paise: 35000,
  due_at: "2026-12-01T18:29:59Z",
  covers_from: "2026-11-24",
  covers_to: "2026-11-30",
  lines: [line("l3", "2026-11-24", "busking", "Busking spot", 15000), line("l4", "2026-11-30", "non_busking", "Non-busking spot", 20000)],
  days_left: -2,
  overdue: true,
  due_soon: false,
};

const WAITING: ComedianBillView = {
  ...DUE_SOON,
  id: "b4",
  bill_number: "B-000104",
  venue_name: "Example Venue D",
  status: "submitted",
  amount_due_paise: 15000,
  lines: [line("l5", "2026-11-28", "busking", "Busking spot", 15000)],
  needs_action: false,
  days_left: 3,
  due_soon: false,
};

const REVISION: ComedianBillView = {
  ...DUE_SOON,
  id: "b5",
  bill_number: "B-000121",
  venue_name: "Example Venue E",
  revision: 2,
  amount_due_paise: 20000,
  lines: [line("l6", "2026-12-02", "non_busking", "Non-busking spot", 20000)],
  days_left: 6,
  due_soon: false,
  with_admin: true,
  escalated: true,
};

const SETTLED_PAID: ComedianBillView = {
  ...DUE_SOON,
  id: "b6",
  bill_number: "B-000090",
  venue_name: "Example Venue A",
  status: "accepted",
  amount_due_paise: 15000,
  lines: [line("l7", "2026-11-20", "busking", "Busking spot", 15000)],
  needs_action: false,
  days_left: null,
  due_soon: false,
};

const SETTLED_OUTSIDE: ComedianBillView = {
  ...SETTLED_PAID,
  id: "b7",
  bill_number: "B-000091",
  venue_name: "Example Venue B",
  status: "paid_offline",
  lines: [line("l8", "2026-11-21", "non_busking", "Non-busking spot", 15000)],
};

const THREAD: ComedianBillMessageView[] = [
  { id: "m1", author_role: "comedian", kind: "review_request", body: "I think this show was cancelled, please check.", revision: 1, created_at: "2026-12-04T09:00:00Z" },
  { id: "m2", author_role: "owner", kind: "owner_reply", body: "It went ahead.\nPlease pay by Friday. <script>alert('x')</script> **bold** <b>not bold</b>", revision: 1, created_at: "2026-12-04T11:00:00Z" },
  { id: "m3", author_role: "owner", kind: "revision_note", body: "Removed one spot that did not happen; sorry about that.", revision: 2, created_at: "2026-12-05T11:00:00Z" },
];

function notice(id: string, title: string, body: string, read: boolean): BillingNotification {
  return {
    id, user_id: "u", kind: "bill_sent", title, body, link: "/payments", bill_id: null, dedupe_key: null,
    created_at: "2026-12-03T10:00:00Z", read_at: read ? "2026-12-03T12:00:00Z" : null,
  };
}

type Scenario = { label: string; bills: ComedianBillView[]; notices: BillingNotification[] };

const SCENARIOS: Record<string, Scenario> = {
  two: {
    label: "Two bills owed (due soon + later)",
    bills: [DUE_SOON, LATER, WAITING, SETTLED_PAID, SETTLED_OUTSIDE],
    notices: [notice("n1", "New bill from Example Venue A", "You have a new bill of ₹150.00, due 10 Dec 2026.", false), notice("n2", "New bill from Example Venue B", "You have a new bill of ₹200.00, due 10 Dec 2026.", false)],
  },
  rejected: {
    label: "One overdue + rejected, one due soon, one revision",
    bills: [OVERDUE_REJECTED, DUE_SOON, REVISION, SETTLED_PAID],
    notices: [notice("n3", "Payment rejected by Example Venue C", "Open the bill to see why.", false), notice("n4", "New bill from Example Venue A", "You have a new bill of ₹150.00, due 10 Dec 2026.", true)],
  },
  waiting: {
    label: "Only waiting on the venue (no action for you)",
    bills: [WAITING, SETTLED_PAID],
    notices: [notice("n5", "Payment submitted", "Waiting for Example Venue D to check it.", false)],
  },
  cleared: { label: "All cleared", bills: [SETTLED_PAID, SETTLED_OUTSIDE], notices: [] },
  empty: { label: "No bills yet", bills: [], notices: [] },
};

export default function DebugPaymentsPreviewPage() {
  const [key, setKey] = useState("two");
  const [openId, setOpenId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  // Fake "mark all read" state per scenario, so the dot behaviour can be seen.
  const [readAll, setReadAll] = useState<Record<string, boolean>>({});

  const sc: Scenario = SCENARIOS[key] ?? SCENARIOS.two!;
  const notices = readAll[key] ? sc.notices.map((n) => ({ ...n, read_at: n.read_at ?? "2026-12-03T12:00:00Z" })) : sc.notices;
  const actionBills = sc.bills.filter((b) => b.needs_action);
  const open = sc.bills.filter((b) => !isSettled(b));
  const settled = sc.bills.filter(isSettled);
  const unread = notices.filter((n) => n.read_at === null).length;
  const dot = actionBills.length > 0 || unread > 0;
  const openBill = sc.bills.find((b) => b.id === openId) ?? null;

  return (
    <div className="min-h-screen bg-zinc-950 px-4 pb-24 pt-20 md:px-6">
      <div className="mx-auto max-w-3xl">
        <h1 className="font-[family-name:var(--font-bebas)] text-3xl uppercase tracking-[0.05em] text-white">Payments: design preview (fake data)</h1>
        <p className="mt-1 text-sm text-zinc-400">Step 4a. Nothing here talks to the API. Pick a scenario, then look at each piece.</p>

        <div className="mt-4 flex flex-wrap gap-2">
          {Object.entries(SCENARIOS).map(([k, s]) => (
            <button
              key={k}
              type="button"
              onClick={() => setKey(k)}
              className={`min-h-[44px] rounded-xl border px-3 text-sm ${k === key ? "border-[#38bdf8] bg-white/[0.06] text-white" : "border-white/15 text-zinc-400"}`}
            >
              {s.label}
            </button>
          ))}
        </div>

        <h2 className="mt-8 font-[family-name:var(--font-bebas)] text-xl uppercase tracking-[0.06em] text-zinc-500">1. Navbar link and dot</h2>
        <div className="mt-2 flex items-center gap-6 rounded-xl border border-white/10 p-3 text-sm text-zinc-400">
          <span>Home</span>
          <span>Venues</span>
          <span className="relative text-white">
            Payments
            {dot ? <span aria-label="needs attention" className="absolute -right-2 -top-1 h-2 w-2 rounded-full bg-[#f59e0b]" /> : null}
          </span>
          <span>About</span>
          <span>Contact</span>
        </div>
        <p className="mt-1 text-xs text-zinc-500">
          Dot: {dot ? "ON" : "OFF"}. Rule: lit while a bill needs action ({actionBills.length}) or a notice is unread ({unread}).
        </p>

        <h2 className="mt-8 font-[family-name:var(--font-bebas)] text-xl uppercase tracking-[0.06em] text-zinc-500">2. Reminder modal</h2>
        <button
          type="button"
          disabled={actionBills.length === 0}
          onClick={() => setModalOpen(true)}
          className="mt-2 min-h-[44px] rounded-xl border border-white/15 px-4 text-sm text-[#38bdf8] disabled:text-zinc-600"
        >
          {actionBills.length === 0 ? "Nothing to show: no bill needs action" : "Show the reminder modal"}
        </button>

        <h2 className="mt-8 font-[family-name:var(--font-bebas)] text-xl uppercase tracking-[0.06em] text-zinc-500">3. Home card</h2>
        <div className="-mx-4 md:-mx-6">
          <HomeBillsCard bills={actionBills} onViewAll={() => {}} />
          {actionBills.length === 0 ? <p className="px-4 pt-2 text-sm text-zinc-500 md:px-6">(No card is shown when nothing needs action.)</p> : null}
        </div>

        <h2 className="mt-8 font-[family-name:var(--font-bebas)] text-xl uppercase tracking-[0.06em] text-zinc-500">4. The /payments page</h2>
        <div className="mt-2 grid gap-4">
          <NoticesStrip
            notices={notices}
            onMarkAllRead={async () => {
              setReadAll((r) => ({ ...r, [key]: true }));
              return { success: true };
            }}
          />
          {sc.bills.length === 0 ? (
            <p className="rounded-2xl border border-white/10 p-5 text-sm text-zinc-400">You have no bills yet. They appear here when a venue sends you one.</p>
          ) : null}
          {open.length > 0 ? (
            <div className="grid gap-3">
              <p className="font-[family-name:var(--font-bebas)] text-sm uppercase tracking-[0.12em] text-zinc-500">Open bills</p>
              {open.map((b) => (
                <BillCard key={b.id} bill={b} onOpen={setOpenId} />
              ))}
            </div>
          ) : null}
          {settled.length > 0 ? (
            <div className="grid gap-3">
              <p className="font-[family-name:var(--font-bebas)] text-sm uppercase tracking-[0.12em] text-zinc-500">Settled</p>
              {settled.map((b) => (
                <BillCard key={b.id} bill={b} onOpen={setOpenId} />
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {modalOpen ? <ReminderModal bills={actionBills} onView={() => setModalOpen(false)} onLater={() => setModalOpen(false)} /> : null}
      {openBill ? (
        <BillDetailSheet bill={openBill} thread={openBill.id === "b5" || openBill.id === "b1" ? THREAD : []} onClose={() => setOpenId(null)} />
      ) : null}
    </div>
  );
}
