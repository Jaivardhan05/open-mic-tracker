"use client";

import { useState } from "react";

import type { BillLineOwnerCancelCategory, OwnerBillDetail } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";
import { lineTitle } from "@/components/payments/BillLines";
import { clearBill, reviseBill, type BillActionResult } from "@/hooks/billActions";

import { CANCEL_CATEGORY_LABELS, formatRupees } from "./format";

// The owner's two pop-ups on a sent bill: "Edit and resend bill" (remove fees, or add removed ones
// back; the database allows one kind per revision) and "Close this bill" (already paid, or waived).
// Each is a sibling of the bill pop-up, never inside it (a fixed overlay inside one is clipped).

const ONLY_FEES = "Amounts and your UPI ID can't be changed.";
const FIELD =
  "min-h-[44px] w-full rounded-xl border border-white/15 bg-zinc-900/80 px-3 text-sm text-white outline-none focus:border-[#38bdf8] disabled:opacity-50";
const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";
const ROW = "flex min-h-[44px] items-center gap-3 text-sm text-zinc-200";
const BOX = "h-5 w-5 shrink-0 accent-[#38bdf8]";

export interface DialogProps {
  detail: OwnerBillDetail;
  onClose: () => void;
  /** The action went through; the message is for a toast. */
  onDone: (message: string) => void;
  /** The bill is not what the pop-up showed: close it, re-read and say why. */
  onStale: (message: string) => void;
}

function useAction({ onDone, onStale }: Pick<DialogProps, "onDone" | "onStale">) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<BillActionResult>, done: string) {
    setError("");
    setBusy(true);
    const r = await action();
    setBusy(false);
    if (r.success) return onDone(done);
    if (r.stale) return onStale(r.error);
    setError(r.error);
  }
  return { busy, error, run };
}

function ErrorText({ text }: { text: string }) {
  return text ? (
    <p role="alert" className="mt-3 text-sm text-red-400">
      {text}
    </p>
  ) : null;
}

function CommentToComedian({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled: boolean }) {
  return (
    <label className="mt-4 flex flex-col gap-1.5">
      <span className={LABEL}>Message to the comedian (at least 5 characters)</span>
      <textarea className={`${FIELD} min-h-[88px] py-2`} maxLength={1000} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

type Choice = { category: BillLineOwnerCancelCategory; note: string };
const FIRST_CHOICE: Choice = { category: "negotiated", note: "" };

function RemoveFeesDialog({ detail, onClose, onDone, onStale }: DialogProps) {
  const { bill, revisions_left: left } = detail;
  const [picked, setPicked] = useState<Record<string, Choice>>({});
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const { busy, error, run } = useAction({ onDone, onStale });

  const chosen = bill.lines.filter((l) => picked[l.id]);
  const removed = chosen.reduce((sum, l) => sum + l.amount_paise, 0);
  const newTotal = bill.amount_due_paise - removed;
  const notesOk = chosen.every((l) => {
    if (l.warning === "cancelled") return true;
    const { category, note: n } = picked[l.id] ?? FIRST_CHOICE;
    const length = n.trim().length;
    return length === 0 ? category !== "other" : length >= 3;
  });
  const nothingLeft = chosen.length === bill.lines.length || (chosen.length > 0 && newTotal <= 0);
  const ready = chosen.length > 0 && notesOk && !nothingLeft && note.trim().length >= 5;

  const toggle = (id: string) =>
    setPicked((p) => {
      const next = { ...p };
      if (next[id]) delete next[id];
      else next[id] = FIRST_CHOICE;
      return next;
    });
  const set = (id: string, change: Partial<Choice>) => setPicked((p) => ({ ...p, [id]: { ...(p[id] ?? FIRST_CHOICE), ...change } }));

  const submit = () =>
    reviseBill(bill, {
      cancel: chosen.map((l) => {
        if (l.warning === "cancelled") return { line_id: l.id };
        const { category, note: n } = picked[l.id] ?? FIRST_CHOICE;
        return { line_id: l.id, category, note: n.trim() || undefined };
      }),
      note: note.trim(),
      confirm: typed,
    });

  if (confirming) {
    return (
      <ModalShell title="Type cancel to confirm" onClose={() => setConfirming(false)} dismissible={!busy}>
        <p className="mt-2 text-sm text-zinc-300">
          You are removing {chosen.length} fee{chosen.length === 1 ? "" : "s"} for {bill.comedian_name}:
        </p>
        <ul className="mt-2 grid gap-1 text-sm text-zinc-400">
          {chosen.map((l) => (
            <li key={l.id}>
              {lineTitle(l)}: {formatRupees(l.amount_paise)}
            </li>
          ))}
        </ul>
        <p className="mt-3 text-sm text-zinc-200">
          The bill goes down by {formatRupees(removed)}, from {formatRupees(bill.amount_due_paise)} to{" "}
          <span className="font-bold text-white">{formatRupees(newTotal)}</span>. Type <span className="font-bold text-white">cancel</span>{" "}
          below.
        </p>
        <input className={`${FIELD} mt-3`} value={typed} autoFocus autoComplete="off" aria-label="Type the word cancel" onChange={(e) => setTyped(e.target.value)} />
        <ErrorText text={error} />
        <div className="mt-5 flex flex-wrap gap-6">
          <CtaButton
            type="button"
            variant="danger"
            disabled={busy || typed.trim().toLowerCase() !== "cancel"}
            onClick={() => void run(submit, `Revised bill sent to ${bill.comedian_name}.`)}
          >
            {busy ? "Saving…" : "Remove and send"}
          </CtaButton>
          <CtaButton type="button" disabled={busy} onClick={() => setConfirming(false)}>
            Go back
          </CtaButton>
        </div>
      </ModalShell>
    );
  }

  return (
    <ModalShell title="Edit and resend bill" subtitle="Remove fees" onClose={onClose} maxWidthClass="max-w-xl">
      <p className="mt-2 text-sm text-zinc-300">
        A revised bill replaces this one. {bill.comedian_name} sees the reason and note you give for each removed fee. A removed fee can be
        added back once. {ONLY_FEES}
      </p>
      {left === 0 ? <p className="mt-2 text-sm text-amber-200">No revisions left: only fees for cancelled shows can be removed.</p> : null}

      <ul className="mt-3 grid gap-2">
        {bill.lines.map((l) => {
          const choice = picked[l.id];
          const locked = left === 0 && l.warning !== "cancelled";
          return (
            <li key={l.id} className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <label className={`${ROW} ${locked ? "opacity-50" : ""}`}>
                <input type="checkbox" className={BOX} checked={!!choice} disabled={locked} onChange={() => toggle(l.id)} />
                <span className="min-w-0 flex-1">{lineTitle(l)}</span>
                <span className="shrink-0 font-bold text-white">{formatRupees(l.amount_paise)}</span>
              </label>
              {l.warning === "cancelled" ? <p className="text-xs text-amber-200">This show or spot was cancelled.</p> : null}
              {choice && l.warning !== "cancelled" ? (
                <div className="mt-2 grid gap-2">
                  <select
                    className={FIELD}
                    aria-label="Reason"
                    value={choice.category}
                    onChange={(e) => set(l.id, { category: e.target.value as BillLineOwnerCancelCategory })}
                  >
                    {(Object.keys(CANCEL_CATEGORY_LABELS) as BillLineOwnerCancelCategory[]).map((c) => (
                      <option key={c} value={c}>
                        {CANCEL_CATEGORY_LABELS[c]}
                      </option>
                    ))}
                  </select>
                  <input
                    className={FIELD}
                    aria-label="Note about this fee"
                    placeholder={choice.category === "other" ? "Note (required)" : "Note (optional)"}
                    maxLength={500}
                    value={choice.note}
                    onChange={(e) => set(l.id, { note: e.target.value })}
                  />
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {nothingLeft ? <p className="mt-2 text-sm text-red-400">That would leave nothing to pay. Use Close this bill instead.</p> : null}

      <CommentToComedian value={note} onChange={setNote} disabled={false} />
      <div className="mt-5 flex flex-wrap gap-6">
        <CtaButton type="button" variant="danger" disabled={!ready} onClick={() => setConfirming(true)}>
          Continue
        </CtaButton>
        <CtaButton type="button" onClick={onClose}>
          Keep the bill as it is
        </CtaButton>
      </div>
    </ModalShell>
  );
}

function AddBackDialog({ detail, onClose, onDone, onStale }: DialogProps) {
  const { bill } = detail;
  const fees = detail.removed_fees.filter((f) => f.can_add_back);
  const [picked, setPicked] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const { busy, error, run } = useAction({ onDone, onStale });
  const added = fees.filter((f) => picked.includes(f.id)).reduce((sum, f) => sum + f.amount_paise, 0);

  return (
    <ModalShell title="Edit and resend bill" subtitle="Add fees back" onClose={onClose} dismissible={!busy} maxWidthClass="max-w-xl">
      <p className="mt-2 text-sm text-zinc-300">
        A revised bill replaces this one. {bill.comedian_name} sees these as added back, with your message, and gets at least 3 more days. A
        fee can be added back only once. {ONLY_FEES}
      </p>
      <ul className="mt-3 grid gap-2">
        {fees.map((f) => (
          <li key={f.id} className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
            <label className={ROW}>
              <input
                type="checkbox"
                className={BOX}
                checked={picked.includes(f.id)}
                disabled={busy}
                onChange={() => setPicked((p) => (p.includes(f.id) ? p.filter((x) => x !== f.id) : [...p, f.id]))}
              />
              <span className="min-w-0 flex-1">{lineTitle(f)}</span>
              <span className="shrink-0 font-bold text-white">{formatRupees(f.amount_paise)}</span>
            </label>
          </li>
        ))}
      </ul>
      {picked.length > 0 ? (
        <p className="mt-3 text-sm text-zinc-200">
          The bill goes up from {formatRupees(bill.amount_due_paise)} to{" "}
          <span className="font-bold text-white">{formatRupees(bill.amount_due_paise + added)}</span>.
        </p>
      ) : null}
      <CommentToComedian value={note} onChange={setNote} disabled={busy} />
      <ErrorText text={error} />
      <div className="mt-5 flex flex-wrap gap-6">
        <CtaButton
          type="button"
          disabled={busy || picked.length === 0 || note.trim().length < 5}
          onClick={() => void run(() => reviseBill(bill, { add_back: picked, note: note.trim() }), `Revised bill sent to ${bill.comedian_name}.`)}
        >
          {busy ? "Saving…" : "Add back and send"}
        </CtaButton>
        <CtaButton type="button" disabled={busy} onClick={onClose}>
          Keep the bill as it is
        </CtaButton>
      </div>
    </ModalShell>
  );
}

const CLEAR_TEXT = {
  waive: {
    title: "They don't need to pay",
    body: (name: string) => `${name} will no longer have to pay it.`,
    button: "Close bill",
    done: "Bill waived.",
  },
  received: {
    title: "They already paid you",
    body: (name: string) => `Use this only if you already have ${name}'s money, for example in cash.`,
    button: "Close bill",
    done: "Bill marked as received outside the app.",
  },
} as const;

function ClearBillDialog({ action, detail, onClose, onDone, onStale }: DialogProps & { action: "waive" | "received" }) {
  const { bill } = detail;
  const text = CLEAR_TEXT[action];
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const { busy, error, run } = useAction({ onDone, onStale });
  const ready = reason.trim().length >= 5 && typed.trim().toLowerCase() === action;

  return (
    <ModalShell title={text.title} subtitle={`${bill.comedian_name} · ${formatRupees(bill.amount_due_paise)}`} onClose={onClose} dismissible={!busy}>
      <p className="mt-2 text-sm text-zinc-300">
        {text.body(bill.comedian_name)} The bill is closed and these spots are never billed again. You can&apos;t undo this.
      </p>
      <label className="mt-4 flex flex-col gap-1.5">
        <span className={LABEL}>Reason (the comedian sees it)</span>
        <textarea className={`${FIELD} min-h-[88px] py-2`} maxLength={500} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
      </label>
      <label className="mt-3 flex flex-col gap-1.5">
        <span className="text-sm text-zinc-300">
          Type <span className="font-bold text-white">{action}</span> to confirm
        </span>
        <input className={FIELD} value={typed} autoComplete="off" disabled={busy} onChange={(e) => setTyped(e.target.value)} />
      </label>
      <ErrorText text={error} />
      <div className="mt-5 flex flex-wrap gap-6">
        <CtaButton type="button" variant="danger" disabled={busy || !ready} onClick={() => void run(() => clearBill(bill, action, reason.trim(), typed), text.done)}>
          {busy ? "Saving…" : text.button}
        </CtaButton>
        <CtaButton type="button" disabled={busy} onClick={onClose}>
          Go back
        </CtaButton>
      </div>
    </ModalShell>
  );
}

function Choice({ label, hint, onClick }: { label: string; hint: string; onClick: () => void }) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
      <CtaButton type="button" className="min-h-[44px]" onClick={onClick}>
        {label}
      </CtaButton>
      <p className="text-xs text-zinc-400">{hint}</p>
    </div>
  );
}

/** What "Edit and resend bill" can do on this bill. Neither: the button is not shown. */
export function editOptions({ bill, removed_fees, revisions_left }: OwnerBillDetail) {
  return {
    // The last fee can't be removed; past the revision limit only cancelled-show fees can.
    remove: bill.lines.length > 1 && (revisions_left > 0 || bill.lines.some((l) => l.warning === "cancelled")),
    add: revisions_left > 0 && removed_fees.some((f) => f.can_add_back),
  };
}

export function EditBillDialog(props: DialogProps) {
  const options = editOptions(props.detail);
  const [picked, setPicked] = useState<"remove" | "add" | null>(null);
  const mode = picked ?? (options.remove && options.add ? null : options.add ? "add" : "remove");
  // With a choice to make, closing a step goes back to the choice.
  const onClose = picked ? () => setPicked(null) : props.onClose;

  if (mode === "remove") return <RemoveFeesDialog {...props} onClose={onClose} />;
  if (mode === "add") return <AddBackDialog {...props} onClose={onClose} />;
  return (
    <ModalShell title="Edit and resend bill" subtitle={props.detail.bill.comedian_name} onClose={props.onClose}>
      <div className="mt-3 grid gap-3">
        <Choice label="Remove fees" hint="Send a lower bill." onClick={() => setPicked("remove")} />
        <Choice label="Add fees back" hint="Restore fees you removed earlier." onClick={() => setPicked("add")} />
      </div>
    </ModalShell>
  );
}

export function CloseBillDialog(props: DialogProps) {
  const [action, setAction] = useState<"waive" | "received" | null>(null);
  if (action) return <ClearBillDialog action={action} {...props} onClose={() => setAction(null)} />;
  return (
    <ModalShell title="Close this bill" subtitle={`${props.detail.bill.comedian_name} · ${formatRupees(props.detail.bill.amount_due_paise)}`} onClose={props.onClose}>
      <p className="mt-2 text-sm text-zinc-300">Why are you closing it?</p>
      <div className="mt-3 grid gap-3">
        <Choice label="They already paid me" hint="In cash or another way outside the app." onClick={() => setAction("received")} />
        <Choice label="They don't need to pay" hint="You are waiving the bill." onClick={() => setAction("waive")} />
      </div>
    </ModalShell>
  );
}
