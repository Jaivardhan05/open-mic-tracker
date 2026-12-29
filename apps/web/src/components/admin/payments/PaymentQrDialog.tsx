"use client";

import { useEffect, useState } from "react";

import type { AdminPaymentQr } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";
import { billingErrorMessage } from "@/components/venue-dashboard/billing/format";
import { authorizedFetch } from "@/lib/apiClient";

import { instant } from "./format";

interface PaymentQrDialogProps {
  venueId: string;
  venueName: string;
  onClose: () => void;
  onRemoved: () => void;
}

// The admin can look at a venue's payment QR and remove it, never upload one.
export default function PaymentQrDialog({ venueId, venueName, onClose, onRemoved }: PaymentQrDialogProps) {
  const [data, setData] = useState<AdminPaymentQr | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/api/admin/payments/venues/${venueId}/qr`;

  useEffect(() => {
    (async () => {
      try {
        const res = await authorizedFetch(path);
        if (!res.ok) return setError(billingErrorMessage(undefined));
        setData((await res.json()) as AdminPaymentQr);
      } catch {
        setError(billingErrorMessage(undefined));
      }
    })();
  }, [path]);

  async function remove() {
    setBusy(true);
    setError("");
    try {
      const res = await authorizedFetch(`${path}/remove`, { method: "POST", body: JSON.stringify({ reason: reason.trim() }) });
      if (res.ok) return onRemoved();
      const body = (await res.json().catch(() => null)) as { code?: string } | null;
      setError(billingErrorMessage(body?.code));
    } catch {
      setError(billingErrorMessage(undefined));
    }
    setBusy(false);
  }

  return (
    <ModalShell title="Payment QR" subtitle={venueName} onClose={onClose} dismissible={!busy}>
      {data?.qr ? (
        <>
          {data.qr.url ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={data.qr.url} alt={`Payment QR of ${venueName}`} className="mt-3 w-56 max-w-full rounded-xl bg-white p-2" />
          ) : null}
          <p className="mt-2 text-sm text-zinc-300">
            Pays <span className="font-bold text-white">{data.qr.upi_id}</span>. Uploaded {instant(data.qr.uploaded_at)}.
            {data.qr.current ? "" : " The venue no longer uses it for new bills."}
          </p>
          <p className="mt-3 text-sm text-zinc-300">
            Removing hides every QR this venue has uploaded, including on bills already sent. The UPI ID on those bills stays.
          </p>
          <label className="mt-3 block text-sm text-zinc-200">
            Reason (the owner will see it)
            <textarea
              className="mt-1 min-h-[88px] w-full rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 text-sm text-white outline-none focus:border-[#38bdf8]/70"
              maxLength={300}
              value={reason}
              disabled={busy}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
        </>
      ) : data ? (
        <p className="mt-3 text-sm text-zinc-400">This venue has no payment QR.</p>
      ) : !error ? (
        <p className="mt-3 text-sm text-zinc-400">Loading…</p>
      ) : null}
      <div className="mt-5 flex flex-wrap gap-6">
        {data?.qr ? (
          <CtaButton type="button" variant="danger" disabled={busy || reason.trim().length < 3} onClick={() => void remove()}>
            {busy ? "Removing…" : "Remove QR"}
          </CtaButton>
        ) : null}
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
