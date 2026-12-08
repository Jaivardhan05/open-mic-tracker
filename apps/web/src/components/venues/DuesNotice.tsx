import Link from "next/link";

import type { ComedianDuesStatus } from "@repo/types";

import { formatRupees } from "@/components/venue-dashboard/billing/format";

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

/** Shown to a comedian on a venue where overdue bills stop new requests. */
export function DuesNotice({ status }: { status: Extract<ComedianDuesStatus, { blocked: true }> }) {
  return (
    <div role="status" className="mb-4 rounded-xl border border-amber-400/50 bg-amber-400/10 px-4 py-3 text-sm text-amber-100">
      {status.linked_only ? (
        <p>You can&apos;t request spots here: there are overdue dues linked to your email address. Contact support if this is wrong.</p>
      ) : (
        <>
          <p className="font-semibold">
            You owe {formatRupees(status.amount_due_paise)} at this venue, so new requests are blocked.
          </p>
          <ul className="mt-1 text-xs">
            {status.bills.map((b) => (
              <li key={b.bill_id}>
                {b.bill_number}: {formatRupees(b.amount_paise)}, due {day(b.due_at)}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs">You can book again once you&apos;ve submitted the payment.</p>
          <Link href="/payments" className="mt-2 inline-block font-semibold underline">
            Open Payments
          </Link>
        </>
      )}
    </div>
  );
}
