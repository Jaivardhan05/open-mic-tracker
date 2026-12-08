"use client";

import { useState } from "react";

import CtaButton from "@/components/CtaButton";
import type { DuesResult } from "@/hooks/useDues";

const INPUT =
  "mt-1 min-h-[44px] w-full rounded-lg border border-white/15 bg-zinc-900/80 px-3 py-2 text-sm text-white outline-none focus:border-[#38bdf8]/70 disabled:opacity-50";

interface ExceptionFormProps {
  /** Admin only: name the comedian by email instead of picking them from the list. */
  askEmail?: boolean;
  onSubmit: (body: { reason: string; expires_on?: string; comedian_email?: string }) => Promise<DuesResult>;
  onDone: () => void;
  onCancel: () => void;
}

// "Let this comedian book despite an overdue bill": a reason and an optional last day.
export default function ExceptionForm({ askEmail = false, onSubmit, onDone, onCancel }: ExceptionFormProps) {
  const [email, setEmail] = useState("");
  const [reason, setReason] = useState("");
  const [until, setUntil] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const ready = !busy && reason.trim().length >= 5 && (!askEmail || email.includes("@"));

  async function submit() {
    setBusy(true);
    setError("");
    const r = await onSubmit({
      reason: reason.trim(),
      ...(until ? { expires_on: until } : {}),
      ...(askEmail ? { comedian_email: email.trim() } : {}),
    });
    setBusy(false);
    if (!r.success) return setError(r.error);
    onDone();
  }

  return (
    <div className="mt-2 grid gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-3">
      {askEmail ? (
        <label className="block text-sm text-zinc-200">
          Comedian&apos;s email
          <input type="email" className={INPUT} value={email} disabled={busy} autoComplete="off" onChange={(e) => setEmail(e.target.value)} />
        </label>
      ) : null}
      <label className="block text-sm text-zinc-200">
        Reason (the comedian doesn&apos;t see it)
        <input className={INPUT} maxLength={500} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
      </label>
      <label className="block text-sm text-zinc-200">
        Last day (optional)
        <input type="date" className={INPUT} min={today} value={until} disabled={busy} onChange={(e) => setUntil(e.target.value)} />
      </label>
      <div className="flex flex-wrap gap-6">
        <CtaButton type="button" disabled={!ready} onClick={() => void submit()}>
          {busy ? "Saving…" : "Allow booking"}
        </CtaButton>
        <CtaButton type="button" disabled={busy} onClick={onCancel}>
          Go back
        </CtaButton>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      ) : null}
    </div>
  );
}
