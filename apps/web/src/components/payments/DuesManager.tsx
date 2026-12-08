"use client";

import { useState } from "react";

import type { DuesPerson } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import { formatRupees } from "@/components/venue-dashboard/billing/format";
import { useDues, type DuesResult } from "@/hooks/useDues";

import ExceptionForm from "./ExceptionForm";

const lastDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

// The dues block for one venue: the switch, who owes, and exceptions. Used by the owner (their own
// venue) and by the admin (any venue, who can also fix the switch).
export default function DuesManager({ base, admin = false }: { base: string; admin?: boolean }) {
  const { data, failed, reload, change } = useDues(base);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The change waiting for "yes, block them now".
  const [confirm, setConfirm] = useState<{ body: Record<string, unknown>; count: number } | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);

  if (!data) {
    return failed ? (
      <div className="text-sm text-red-400">
        Couldn&apos;t load this.{" "}
        <CtaButton type="button" onClick={() => void reload()}>
          Try again
        </CtaButton>
      </div>
    ) : (
      <p className="text-sm text-zinc-500">Loading…</p>
    );
  }

  async function run(action: () => Promise<DuesResult>, body?: Record<string, unknown>) {
    setBusy(true);
    setError("");
    const r = await action();
    setBusy(false);
    setConfirm(null);
    if (r.success) return;
    if (body && r.wouldBlock !== undefined) setConfirm({ body, count: r.wouldBlock });
    else setError(r.error);
  }

  const setSwitch = (body: Record<string, unknown>) => void run(() => change("PATCH", "", body), body);
  const locked = !admin && data.admin_override !== null;
  const adminChoice = data.admin_override === null ? "owner" : data.admin_override === "strict" ? "on" : "off";

  function personLine(p: DuesPerson) {
    const owes = p.bills > 0 ? `${formatRupees(p.amount_due_paise)} overdue (${p.bills} bill${p.bills === 1 ? "" : "s"})` : "Nothing overdue now";
    if (!p.exception) return owes;
    const until = p.exception.expires_at ? ` until ${lastDay(p.exception.expires_at)}` : "";
    return `${owes}. Allowed${until}${p.exception.by_admin ? " by the admin" : ""}: ${p.exception.reason}`;
  }

  return (
    <div className="grid gap-3">
      {!data.billing_on ? <p className="text-sm text-amber-200">Billing is off, so nobody is blocked.</p> : null}

      {admin ? (
        <label className="block text-sm text-zinc-200">
          Block comedians with overdue bills
          <select
            className="mt-1 min-h-[44px] w-full rounded-lg border border-white/15 bg-zinc-900/80 px-3 text-sm text-white outline-none focus:border-[#38bdf8]/70"
            value={adminChoice}
            disabled={busy}
            onChange={(e) => setSwitch({ override: e.target.value === "owner" ? null : e.target.value === "on" })}
          >
            <option value="owner">Owner decides (now {data.owner_choice === "strict" ? "on" : data.owner_choice === "lenient" ? "off" : "not chosen"})</option>
            <option value="on">Always on</option>
            <option value="off">Always off</option>
          </select>
          <span className="mt-1 block text-xs text-zinc-500">The block is {data.block_on ? "on" : "off"} right now.</span>
        </label>
      ) : (
        <label className="flex items-start gap-3 text-sm text-zinc-300">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4"
            checked={data.block_on}
            disabled={busy || locked}
            onChange={(e) => setSwitch({ block: e.target.checked })}
          />
          <span>
            Block comedians with overdue bills from booking here.
            <span className="block text-xs text-zinc-500">
              {locked
                ? "Set by the admin, so you can't change it."
                : "They can't request new spots and you can't accept them. Spots already accepted stay."}
            </span>
          </span>
        </label>
      )}

      {confirm ? (
        <div className="rounded-xl border border-amber-400/50 bg-amber-400/10 p-3 text-sm text-amber-100">
          <p>
            {confirm.count} comedian{confirm.count === 1 ? "" : "s"} will be blocked right away. Turn the block on?
          </p>
          <div className="mt-1 flex flex-wrap gap-6">
            <CtaButton type="button" disabled={busy} onClick={() => setSwitch({ ...confirm.body, confirmed: true })}>
              Turn on
            </CtaButton>
            <CtaButton type="button" disabled={busy} onClick={() => setConfirm(null)}>
              Go back
            </CtaButton>
          </div>
        </div>
      ) : null}

      {data.people.length === 0 ? (
        <p className="text-sm text-zinc-500">Nobody has an overdue bill.</p>
      ) : (
        <ul className="grid gap-2">
          {data.people.map((p) => (
            <li key={p.comedian_id} className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <p className="break-words text-sm font-semibold text-white">{p.comedian_name}</p>
              <p className="break-words text-xs text-zinc-400">{personLine(p)}</p>
              {p.exception ? (
                !admin && p.exception.by_admin ? null : (
                  <CtaButton
                    type="button"
                    className="min-h-[44px]"
                    disabled={busy}
                    onClick={() => void run(() => change("POST", `/exceptions/${encodeURIComponent(p.comedian_id)}/remove`))}
                  >
                    Remove exception
                  </CtaButton>
                )
              ) : openFor === p.comedian_id ? (
                <ExceptionForm
                  onSubmit={(body) => change("POST", "/exceptions", { ...body, comedian_id: p.comedian_id })}
                  onDone={() => setOpenFor(null)}
                  onCancel={() => setOpenFor(null)}
                />
              ) : (
                <CtaButton type="button" className="min-h-[44px]" disabled={busy} onClick={() => setOpenFor(p.comedian_id)}>
                  Allow booking
                </CtaButton>
              )}
            </li>
          ))}
        </ul>
      )}

      {admin ? (
        openFor === "email" ? (
          <ExceptionForm
            askEmail
            onSubmit={(body) => change("POST", "/exceptions", body)}
            onDone={() => setOpenFor(null)}
            onCancel={() => setOpenFor(null)}
          />
        ) : (
          <div>
            <CtaButton type="button" className="min-h-[44px]" onClick={() => setOpenFor("email")}>
              Allow someone by email
            </CtaButton>
          </div>
        )
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      ) : null}
    </div>
  );
}
