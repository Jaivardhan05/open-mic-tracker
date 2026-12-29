"use client";

import { useState } from "react";

import type { AdminBillingVenue, AdminBillingVenues } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";
import DuesManager from "@/components/payments/DuesManager";
import StatusBadge from "@/components/payments/StatusBadge";
import { formatDay, formatRupees } from "@/components/venue-dashboard/billing/format";
import { adminDues } from "@/hooks/useDues";
import { remindOwner, setVenueBilling, unlockSpots, type AdminActionResult } from "@/hooks/useAdminPayments";

import { instant } from "./format";
import PaymentQrDialog from "./PaymentQrDialog";

const INPUT =
  "mt-1 min-h-[44px] w-full rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 text-sm text-white outline-none focus:border-[#38bdf8]/70 disabled:opacity-50";
const WEEK_HOURS = 168;

const BLOCKED: Record<string, string> = {
  billing_off: "Billing is off for the whole app, or has no start date.",
  venue_not_active: "The venue isn't active.",
  ambiguous_venue: "The owner has more than one venue.",
};

type Dialog = { kind: "switch" | "unlock"; venue: AdminBillingVenue };

interface VenueBillingListProps {
  data: AdminBillingVenues;
  /** Something changed: re-read, and show the message if there is one. */
  onChanged: (message?: string) => void;
}

export default function VenueBillingList({ data, onChanged }: VenueBillingListProps) {
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [duesVenue, setDuesVenue] = useState<AdminBillingVenue | null>(null);
  const [qrVenue, setQrVenue] = useState<AdminBillingVenue | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  async function remind(v: AdminBillingVenue) {
    setBusyId(v.venue_id);
    const r = await remindOwner(v.venue_id);
    setBusyId(null);
    setErrors((e) => ({ ...e, [v.venue_id]: r.success ? "" : r.error }));
    onChanged(r.success ? `Reminder sent for ${v.name}.` : undefined);
  }

  return (
    <>
      {!data.billing_enabled || !data.billing_start_date ? (
        <p className="mb-3 rounded-xl border border-amber-400/50 bg-amber-400/10 p-3 text-sm text-amber-100">
          Billing is switched off for the whole app, so no venue can bill. That switch is not on this page.
        </p>
      ) : (
        <p className="mb-3 text-xs text-zinc-500">Billing covers shows from {formatDay(data.billing_start_date)}.</p>
      )}
      <ul className="grid gap-3">
        {data.venues.map((v) => (
          <li key={v.venue_id} className="glass-panel rounded-2xl p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="break-words font-semibold text-white">{v.name}</p>
                <p className="text-xs text-zinc-500">{[v.city, v.owner_name].filter(Boolean).join(" · ")}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <StatusBadge text={v.enabled ? "Billing on" : "Billing off"} tone={v.enabled ? "green" : "neutral"} />
                {v.suspended ? <StatusBadge text="Suspended" tone="red" /> : null}
                {v.sitting ? <StatusBadge text="Sitting" tone="amber" /> : null}
                {v.enabled && !v.payee_set ? <StatusBadge text="No UPI ID yet" tone="amber" /> : null}
              </div>
            </div>

            {v.enabled ? (
              <div className="mt-2 text-sm text-zinc-300">
                {v.blocked_reason ? (
                  <p className="text-amber-200">{BLOCKED[v.blocked_reason] ?? "This venue can't bill right now."}</p>
                ) : v.spots === 0 ? (
                  <p className="text-zinc-400">Nothing waiting to be billed.</p>
                ) : (
                  <p>
                    {v.spots} spot{v.spots === 1 ? "" : "s"} from {v.comedians} comedian{v.comedians === 1 ? "" : "s"}, {formatRupees(v.total_paise)} not
                    billed yet. The oldest was {v.days_waiting} day{v.days_waiting === 1 ? "" : "s"} ago.
                  </p>
                )}
                {v.unpriced_spots > 0 ? <p className="text-xs text-amber-200">{v.unpriced_spots} spot(s) have no price and can&apos;t be billed.</p> : null}
                {v.open_batch_hours !== null && v.open_batch_hours >= WEEK_HOURS ? (
                  <p className="text-xs text-amber-200">A draft has been left open for {Math.floor(v.open_batch_hours / 24)} days.</p>
                ) : null}
              </div>
            ) : null}
            <p className="mt-1 text-xs text-zinc-500">
              {v.unlocked_from ? `Older spots unlocked from ${formatDay(v.unlocked_from)}. ` : ""}
              {v.last_reminded_at ? `Last reminded ${instant(v.last_reminded_at)}.` : ""}
            </p>

            <div className="flex flex-wrap gap-x-6">
              <CtaButton type="button" className="min-h-[44px]" onClick={() => setDialog({ kind: "switch", venue: v })}>
                {v.enabled ? "Turn billing off" : "Turn billing on"}
              </CtaButton>
              {v.enabled && v.spots > 0 ? (
                <CtaButton type="button" className="min-h-[44px]" disabled={busyId === v.venue_id} onClick={() => void remind(v)}>
                  {busyId === v.venue_id ? "Sending…" : "Remind owner"}
                </CtaButton>
              ) : null}
              {v.enabled ? (
                <CtaButton type="button" className="min-h-[44px]" onClick={() => setDialog({ kind: "unlock", venue: v })}>
                  Unlock older spots
                </CtaButton>
              ) : null}
              {v.enabled ? (
                <CtaButton type="button" className="min-h-[44px]" onClick={() => setDuesVenue(v)}>
                  Dues block
                </CtaButton>
              ) : null}
              {v.has_qr ? (
                <CtaButton type="button" className="min-h-[44px]" onClick={() => setQrVenue(v)}>
                  Payment QR
                </CtaButton>
              ) : null}
            </div>
            {errors[v.venue_id] ? (
              <p role="alert" className="text-sm text-red-400">
                {errors[v.venue_id]}
              </p>
            ) : null}
          </li>
        ))}
      </ul>

      {duesVenue ? (
        <ModalShell title="Dues block" subtitle={duesVenue.name} onClose={() => setDuesVenue(null)}>
          <div className="mt-4">
            <DuesManager base={adminDues(duesVenue.venue_id)} admin />
          </div>
        </ModalShell>
      ) : null}

      {qrVenue ? (
        <PaymentQrDialog
          key={qrVenue.venue_id}
          venueId={qrVenue.venue_id}
          venueName={qrVenue.name}
          onClose={() => setQrVenue(null)}
          onRemoved={() => {
            setQrVenue(null);
            onChanged(`Payment QR removed for ${qrVenue.name}.`);
          }}
        />
      ) : null}

      {dialog ? (
        <VenueDialog
          key={`${dialog.kind}:${dialog.venue.venue_id}`}
          {...dialog}
          onClose={() => setDialog(null)}
          onDone={(message) => {
            setDialog(null);
            onChanged(message);
          }}
        />
      ) : null}
    </>
  );
}

function VenueDialog({ kind, venue, onClose, onDone }: Dialog & { onClose: () => void; onDone: (message: string) => void }) {
  const [from, setFrom] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const switching = kind === "switch";
  const ready = !busy && (switching || (from !== "" && reason.trim().length >= 10));
  const verb = switching ? (venue.enabled ? "Turn billing off" : "Turn billing on") : "Unlock";

  async function run() {
    setBusy(true);
    setError("");
    const r: AdminActionResult = switching
      ? await setVenueBilling(venue.venue_id, !venue.enabled)
      : await unlockSpots(venue.venue_id, from, reason.trim());
    setBusy(false);
    if (!r.success) return setError(r.error);
    onDone(switching ? `Billing is ${venue.enabled ? "off" : "on"} for ${venue.name}.` : `Older spots unlocked for ${venue.name}.`);
  }

  return (
    <ModalShell title={switching ? verb : "Unlock older spots"} subtitle={venue.name} onClose={onClose} dismissible={!busy}>
      <p className="mt-3 text-sm text-zinc-300">
        {!switching
          ? "Spots older than the billing window can't be billed. Unlocking lets this venue bill spots from the date you pick."
          : venue.enabled
            ? "The venue can't create new bills while billing is off. Bills already sent can still be paid and checked."
            : "The venue owner will be able to create and send bills."}
      </p>
      {!switching ? (
        <>
          <label className="mt-4 block text-sm text-zinc-200">
            Allow spots from
            <input type="date" className={INPUT} max={today} value={from} disabled={busy} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="mt-3 block text-sm text-zinc-200">
            Reason
            <textarea className={`${INPUT} min-h-[96px]`} maxLength={500} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
          </label>
          <p className="mt-1 text-xs text-zinc-500">At least 10 characters.</p>
        </>
      ) : null}
      <div className="mt-5 flex flex-wrap gap-6">
        <CtaButton type="button" disabled={!ready} onClick={() => void run()}>
          {busy ? "Saving…" : verb}
        </CtaButton>
        <CtaButton type="button" disabled={busy} onClick={onClose}>
          Go back
        </CtaButton>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-red-400">
          {error}
        </p>
      ) : null}
    </ModalShell>
  );
}
