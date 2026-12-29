"use client";

import { useState } from "react";

import type { OwnerBillingSettingsView } from "@repo/types";

import CtaButton from "@/components/CtaButton";

import type { BillingActionResult } from "@/hooks/useOwnerBilling";

import PaymentQrSettings from "./PaymentQrSettings";

interface BillingSettingsCardProps {
  settings: OwnerBillingSettingsView;
  onSavePayee: (upiId: string, payeeName: string) => Promise<BillingActionResult>;
  onSaveUtr: (required: boolean) => Promise<BillingActionResult>;
  onSaveDueDays: (days: number) => Promise<BillingActionResult>;
  onSaved: (message: string) => void;
}

const FIELD =
  "min-h-[44px] w-full rounded-xl border border-white/15 bg-zinc-900/80 px-3 text-sm text-white outline-none focus:border-[#38bdf8]";
const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";

// Where comedians pay, whether a UTR is compulsory, and how long they have. The payee is typed
// twice and confirmed in a second step. UTR and due-days apply to bills sent from now on only.
export default function BillingSettingsCard({
  settings,
  onSavePayee,
  onSaveUtr,
  onSaveDueDays,
  onSaved,
}: BillingSettingsCardProps) {
  const [editing, setEditing] = useState(settings.payee_upi_id === null);
  const [upi, setUpi] = useState("");
  const [upiAgain, setUpiAgain] = useState("");
  const [name, setName] = useState(settings.payee_name ?? "");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [days, setDays] = useState<number | null>(null);

  const upiTrim = upi.trim();
  const sameTwice = upiTrim.length > 0 && upiTrim === upiAgain.trim();
  const nameOk = name.trim().length >= 2;

  async function run(fn: () => Promise<BillingActionResult>, okMessage: string): Promise<boolean> {
    setError("");
    setBusy(true);
    const r = await fn();
    setBusy(false);
    if (!r.success) {
      setError(r.error ?? "Couldn't save.");
      return false;
    }
    onSaved(okMessage);
    return true;
  }

  async function handleConfirmPayee() {
    const ok = await run(() => onSavePayee(upiTrim, name.trim()), "Payment details saved.");
    if (ok) {
      setEditing(false);
      setConfirming(false);
      setUpi("");
      setUpiAgain("");
    }
  }

  const dueValue = days ?? settings.due_days;

  return (
    <div className="grid gap-5">
      <div>
        <h3 className="font-[family-name:var(--font-bebas)] text-xl uppercase tracking-[0.05em] text-white">Where comedians pay</h3>

        {!editing && settings.payee_upi_id ? (
          <div className="mt-2 text-sm text-zinc-300">
            <p>
              <span className="font-bold text-white">{settings.payee_upi_id}</span>
              {settings.payee_name ? ` (${settings.payee_name})` : ""}
            </p>
            <p className="mt-1 text-xs text-zinc-500">Bills you have already sent keep the details they were sent with. Changing the UPI ID removes your QR.</p>
            <div className="mt-2">
              <CtaButton type="button" onClick={() => setEditing(true)}>
                Change
              </CtaButton>
            </div>
          </div>
        ) : (
          <div className="mt-2 grid gap-3 md:max-w-md">
            {!confirming ? (
              <>
                <label className="flex flex-col gap-1.5">
                  <span className={LABEL}>UPI ID</span>
                  <input className={FIELD} value={upi} onChange={(e) => setUpi(e.target.value)} placeholder="name@bank" autoComplete="off" />
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className={LABEL}>Type the UPI ID again</span>
                  <input className={FIELD} value={upiAgain} onChange={(e) => setUpiAgain(e.target.value)} autoComplete="off" />
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className={LABEL}>Name on the UPI account</span>
                  <input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
                </label>
                {upiAgain && !sameTwice ? <p className="text-sm text-red-400">The two UPI IDs don&apos;t match.</p> : null}
                <div className="flex gap-4">
                  <CtaButton type="button" disabled={!sameTwice || !nameOk} onClick={() => setConfirming(true)}>
                    Continue
                  </CtaButton>
                  {settings.payee_upi_id ? (
                    <CtaButton type="button" onClick={() => setEditing(false)}>
                      Cancel
                    </CtaButton>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <p className="text-sm text-zinc-300">
                  Comedians will be asked to pay <span className="font-bold text-white">{upiTrim}</span> ({name.trim()}). Check it
                  carefully: payments go straight to this account.
                </p>
                <div className="flex gap-4">
                  <CtaButton type="button" disabled={busy} onClick={handleConfirmPayee}>
                    {busy ? "Saving…" : "Yes, this is correct"}
                  </CtaButton>
                  <CtaButton type="button" disabled={busy} onClick={() => setConfirming(false)}>
                    Go back
                  </CtaButton>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Keyed by the UPI ID: changing it removes the QR, so it is read again. */}
      <PaymentQrSettings
        key={settings.payee_upi_id ?? ""}
        upiId={editing ? null : settings.payee_upi_id}
        onSaved={onSaved}
      />

      <div>
        <h3 className="font-[family-name:var(--font-bebas)] text-xl uppercase tracking-[0.05em] text-white">Payment reference (UTR)</h3>
        <label className="mt-2 flex items-start gap-3 text-sm text-zinc-300">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4"
            checked={settings.utr_required}
            disabled={busy}
            onChange={(e) => void run(() => onSaveUtr(e.target.checked), "UTR setting saved.")}
          />
          <span>
            Comedians must enter the 12-digit UTR when they submit a payment.
            <span className="block text-xs text-zinc-500">
              Optional by default. Applies to bills you send from now on; bills already sent are not changed.
            </span>
          </span>
        </label>
      </div>

      <div>
        <h3 className="font-[family-name:var(--font-bebas)] text-xl uppercase tracking-[0.05em] text-white">Time to pay</h3>
        <div className="mt-2 flex flex-wrap items-end gap-4">
          <label className="flex flex-col gap-1.5">
            <span className={LABEL}>Days after you send a bill</span>
            <select
              className={`${FIELD} min-w-[10rem]`}
              value={dueValue}
              disabled={busy}
              onChange={(e) => setDays(Number(e.target.value))}
            >
              {Array.from({ length: 12 }, (_, i) => i + 3).map((d) => (
                <option key={d} value={d}>
                  {d} days
                </option>
              ))}
            </select>
          </label>
          <span className="inline-flex min-h-[44px] items-center">
            <CtaButton
              type="button"
              disabled={busy || dueValue === settings.due_days}
              onClick={async () => {
                const ok = await run(() => onSaveDueDays(dueValue), "Time to pay saved.");
                if (ok) setDays(null);
              }}
            >
              Save
            </CtaButton>
          </span>
        </div>
        <p className="mt-2 text-xs text-zinc-500">Applies to bills you send from now on. The due time is the end of that day, India time.</p>
      </div>

      {error ? <p className="text-sm text-red-400">{error}</p> : null}
    </div>
  );
}
