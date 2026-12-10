"use client";

import { useEffect, useState } from "react";

import type { AdminAccount, AdminAccountSearch } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";
import ConfirmByTyping, { matchesTypedWord } from "@/components/admin/ConfirmByTyping";
import StatusBadge from "@/components/payments/StatusBadge";
import { useToast } from "@/context/ToastContext";
import { deactivateAccount, lookupAccount, reactivateAccount, relinkEmail, searchAccounts, unlinkEmail } from "@/hooks/useAdminAccounts";

const INPUT =
  "mt-1 min-h-[44px] w-full rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 text-sm text-white outline-none focus:border-[#38bdf8]/70 disabled:opacity-50";

const ROLE: Record<AdminAccount["role"], string> = { comedian: "Comedian", venue_producer: "Venue producer", admin: "Admin" };

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Why the account can't be deactivated right now, one line each. */
function blockerLines({ blockers: b }: AdminAccount): string[] {
  const lines: string[] = [];
  if (b.is_admin) lines.push("Admin accounts can't be deactivated.");
  if (b.open_bills > 0) lines.push(`${plural(b.open_bills, "open bill")}. Each has to be settled, closed or waived.`);
  if (b.upcoming_spots > 0) lines.push(`${plural(b.upcoming_spots, "upcoming accepted spot")}. It has to be cancelled, or performed and 15 days passed.`);
  if (b.recent_spots > 0)
    lines.push(
      `Performed ${plural(b.recent_spots, "paid spot")} in the last 15 days that may still be billed.${b.recent_clear_at ? ` Clears on ${day(b.recent_clear_at)}.` : ""}`,
    );
  if (b.live_venues.length > 0) lines.push(`Runs a live venue (${b.live_venues.join(", ")}). Suspend it first.`);
  return lines;
}

const SEARCH_DELAY_MS = 300;

type Action = "deactivate" | "reactivate" | "unlink" | "relink";

const ACTIONS: Record<Action, { title: string; verb: string; explain: string; done: string }> = {
  deactivate: {
    title: "Deactivate account",
    verb: "Deactivate",
    explain: "They are signed out and can't sign in again. Pending and waitlisted requests are cancelled, and unsent draft bills are dropped.",
    done: "Account deactivated.",
  },
  reactivate: {
    title: "Reactivate account",
    verb: "Reactivate",
    explain: "They can sign in again. Requests that were cancelled stay cancelled.",
    done: "Account reactivated.",
  },
  unlink: {
    title: "Unlink email",
    verb: "Unlink",
    explain: "Overdue bills of other accounts with the same email will no longer block this one, and its bills will no longer block them.",
    done: "Account unlinked.",
  },
  relink: {
    title: "Link email again",
    verb: "Link again",
    explain: "Accounts with the same email count as one person for the dues block again.",
    done: "Account linked again.",
  },
};

export default function AccountsPanel() {
  const [query, setQuery] = useState("");
  // null = no list: nothing typed yet, still searching, or a result has been opened.
  const [found, setFound] = useState<AdminAccountSearch | null>(null);
  const [searching, setSearching] = useState(false);
  const [account, setAccount] = useState<AdminAccount | null>(null);
  const [error, setError] = useState("");
  const [action, setAction] = useState<Action | null>(null);
  const { showToast } = useToast();

  // Searches once typing pauses. An answer to an older query is ignored.
  useEffect(() => {
    const q = query.trim();
    setFound(null);
    setError("");
    if (q.length < 2) {
      setSearching(false);
      return;
    }
    let stale = false;
    setSearching(true);
    const timer = setTimeout(async () => {
      const r = await searchAccounts(q);
      if (stale) return;
      setSearching(false);
      if (r.success) setFound(r.data);
      else setError(r.error);
    }, SEARCH_DELAY_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [query]);

  /** Opens (or re-reads) one account. */
  async function open(address: string) {
    setError("");
    const r = await lookupAccount(address);
    setAccount(r.success ? r.data : null);
    if (r.success) setFound(null);
    else setError(r.error);
  }

  const blockers = account ? blockerLines(account) : [];

  return (
    <>
      <div className="glass-panel rounded-2xl p-4">
        <label className="block text-sm text-zinc-200">
          Find an account by name, email or venue
          <input
            type="search"
            className={INPUT}
            maxLength={100}
            value={query}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => {
              setQuery(e.target.value);
              setAccount(null);
            }}
          />
        </label>
        <p aria-live="polite" className="mt-2 text-xs text-zinc-500">
          {searching ? "Searching…" : found && found.results.length === 0 ? "No account matches." : ""}
        </p>
        {found && found.results.length > 0 ? (
          <ul className="divide-y divide-white/10">
            {found.results.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  className="flex min-h-[44px] w-full flex-wrap items-center justify-between gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-white/[0.06]"
                  onClick={() => void open(m.email)}
                >
                  <span className="min-w-0">
                    <span className="block break-words text-sm font-semibold text-white">
                      {m.name}
                      {m.venue_names.length > 0 ? <span className="font-normal text-zinc-300"> · {m.venue_names.join(", ")}</span> : null}
                    </span>
                    <span className="block break-all text-xs text-zinc-500">
                      {ROLE[m.role]} · {m.email}
                    </span>
                  </span>
                  {m.is_active ? null : <StatusBadge text="Deactivated" tone="red" />}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {found?.more ? <p className="mt-2 text-xs text-zinc-500">Showing the first {found.results.length}. Type more to narrow it down.</p> : null}
        {error ? (
          <p role="alert" className="mt-2 text-sm text-red-400">
            {error}
          </p>
        ) : null}
      </div>

      {account ? (
        <div className="glass-panel mt-3 rounded-2xl p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="break-words font-semibold text-white">{account.name}</p>
              <p className="break-all text-xs text-zinc-500">
                {ROLE[account.role]} · {account.email}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <StatusBadge text={account.is_active ? "Active" : "Deactivated"} tone={account.is_active ? "green" : "red"} />
              {account.email_unlinked ? <StatusBadge text="Email unlinked" tone="neutral" /> : null}
            </div>
          </div>

          {!account.is_active && account.sign_in_banned === false ? (
            <p className="mt-3 text-sm text-amber-200">Sign-in wasn&apos;t blocked. The app still refuses them; press Deactivate again to finish.</p>
          ) : null}
          {account.is_active && account.sign_in_banned ? (
            <p className="mt-3 text-sm text-amber-200">Sign-in is still blocked. Press Reactivate to finish.</p>
          ) : null}

          {account.is_active && blockers.length > 0 ? (
            <div className="mt-3 rounded-xl border border-amber-400/50 bg-amber-400/10 p-3 text-sm text-amber-100">
              <p className="font-semibold">Can&apos;t be deactivated yet</p>
              <ul className="mt-1 list-disc pl-5">
                {blockers.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {account.matching_accounts > 0 || account.email_unlinked ? (
            <p className="mt-3 text-sm text-zinc-400">
              {account.email_unlinked
                ? "Unlinked: other accounts with the same email don't affect this one's dues block."
                : `${plural(account.matching_accounts, "other account")} with the same email. Overdue bills count across them.`}
            </p>
          ) : null}

          <div className="mt-2 flex flex-wrap gap-x-6">
            {account.is_active && blockers.length === 0 ? (
              <CtaButton type="button" variant="danger" className="min-h-[44px]" onClick={() => setAction("deactivate")}>
                Deactivate
              </CtaButton>
            ) : null}
            {!account.is_active && account.sign_in_banned === false ? (
              <CtaButton type="button" variant="danger" className="min-h-[44px]" onClick={() => setAction("deactivate")}>
                Deactivate again
              </CtaButton>
            ) : null}
            {!account.is_active || account.sign_in_banned ? (
              <CtaButton type="button" className="min-h-[44px]" onClick={() => setAction("reactivate")}>
                Reactivate
              </CtaButton>
            ) : null}
            {account.email_unlinked ? (
              <CtaButton type="button" className="min-h-[44px]" onClick={() => setAction("relink")}>
                Link email again
              </CtaButton>
            ) : account.matching_accounts > 0 ? (
              <CtaButton type="button" className="min-h-[44px]" onClick={() => setAction("unlink")}>
                Unlink email
              </CtaButton>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Outside the glass panels, whose backdrop filter would clip the overlay. */}
      {account && action ? (
        <ActionDialog
          key={action}
          action={action}
          account={account}
          onClose={() => setAction(null)}
          onDone={(message) => {
            setAction(null);
            showToast(message);
            void open(account.email);
          }}
        />
      ) : null}
    </>
  );
}

function ActionDialog({
  action,
  account,
  onClose,
  onDone,
}: {
  action: Action;
  account: AdminAccount;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { title, verb, explain, done } = ACTIONS[action];
  const needsWord = action === "deactivate";
  const ready = !busy && reason.trim().length >= 10 && (!needsWord || matchesTypedWord(typed, "deactivate"));

  async function run() {
    setBusy(true);
    setError("");
    const text = reason.trim();
    const r =
      action === "deactivate"
        ? await deactivateAccount(account.id, text, typed)
        : action === "reactivate"
          ? await reactivateAccount(account.id, text)
          : action === "unlink"
            ? await unlinkEmail(account.id, text)
            : await relinkEmail(account.id, text);
    setBusy(false);
    if (!r.success) return setError(r.error);
    const banFailed = action === "deactivate" && "sign_in_banned" in r.data && r.data.sign_in_banned === false;
    onDone(banFailed ? "Deactivated, but sign-in wasn't blocked. Try again." : done);
  }

  return (
    <ModalShell title={title} subtitle={account.name} onClose={onClose} dismissible={!busy}>
      <p className="mt-3 text-sm text-zinc-300">{explain}</p>
      <label className="mt-4 block text-sm text-zinc-200">
        Reason
        <textarea className={`${INPUT} min-h-[96px]`} maxLength={500} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
      </label>
      <p className="mt-1 text-xs text-zinc-500">At least 10 characters. Only admins can see it.</p>
      {needsWord ? (
        <div className="mt-4">
          <ConfirmByTyping id="deactivate-confirm" word="deactivate" value={typed} onChange={setTyped} disabled={busy} />
        </div>
      ) : null}
      <div className="mt-5 flex flex-wrap gap-6">
        <CtaButton type="button" variant={needsWord ? "danger" : "default"} disabled={!ready} onClick={() => void run()}>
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
