"use client";

import { useState } from "react";

import type { ComedianSubmissionView } from "@repo/types";

import CtaButton from "@/components/CtaButton";
import { fetchProofUrl } from "@/hooks/useSubmitPayment";

import StatusBadge from "./StatusBadge";
import { formatDue, type BadgeTone } from "./format";

const LABEL = "font-[family-name:var(--font-bebas)] text-xs uppercase tracking-[0.12em] text-zinc-500";

const STATUS: Record<ComedianSubmissionView["status"], { text: string; tone: BadgeTone }> = {
  pending: { text: "Waiting for the venue", tone: "amber" },
  accepted: { text: "Accepted", tone: "green" },
  rejected: { text: "Rejected", tone: "red" },
};

// One screenshot, fetched only when asked for. The link lasts about a minute; the picture stays
// on screen once loaded.
function Proof({ fileId, number }: { fileId: string; number: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");

  async function toggle() {
    if (url) return setUrl(null);
    setState("loading");
    const next = await fetchProofUrl(fileId);
    setUrl(next);
    setState(next ? "idle" : "failed");
  }

  return (
    <li>
      <CtaButton type="button" className="min-h-[44px]" onClick={toggle} disabled={state === "loading"}>
        {state === "loading" ? "Loading…" : `${url ? "Hide" : "View"} screenshot ${number}`}
      </CtaButton>
      {state === "failed" ? <p className="text-xs text-red-400">Couldn&apos;t open it. Please try again.</p> : null}
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element -- a short-lived signed link, which next/image must not cache
        <img
          src={url}
          alt={`Payment screenshot ${number}`}
          className="max-h-[60vh] w-full rounded-xl border border-white/10 object-contain"
          onError={() => {
            setUrl(null);
            setState("failed");
          }}
        />
      ) : null}
    </li>
  );
}

interface SubmissionHistoryProps {
  submissions: ComedianSubmissionView[];
  showRevision?: boolean;
  /** A payment the venue never decided before the admin closed the bill. */
  closedByAdmin?: boolean;
}

export default function SubmissionHistory({ submissions, showRevision = false, closedByAdmin = false }: SubmissionHistoryProps) {
  if (submissions.length === 0) return null;
  return (
    <div className="mt-5">
      <p className={LABEL}>What you&apos;ve submitted</p>
      <ul className="mt-2 grid gap-2">
        {submissions.map((s) => (
          <li key={s.id} className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-zinc-300">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {showRevision ? `Revision ${s.revision}, attempt` : "Attempt"} {s.attempt_no}, {formatDue(s.submitted_at)}
              </span>
              <StatusBadge text={closedByAdmin && s.status === "pending" ? "Not decided" : STATUS[s.status].text} tone={STATUS[s.status].tone} />
            </div>
            <p className="mt-1 text-xs text-zinc-400">{s.utr ? `UTR ${s.utr}` : "No UTR given"}</p>
            {s.status === "rejected" && s.decision_reason ? <p className="mt-1 text-xs text-red-300">Venue&apos;s reason: {s.decision_reason}</p> : null}
            {s.file_ids.length > 0 ? (
              <ul className="mt-1">
                {s.file_ids.map((id, i) => (
                  <Proof key={id} fileId={id} number={i + 1} />
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-xs text-zinc-500">The screenshots were removed after the retention period.</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
