"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import CtaButton from "@/components/CtaButton";
import { fetchProofUrl } from "@/hooks/useSubmitPayment";

// The screenshots of one submission, for the owner who has to judge them: loaded as soon as they
// are shown. Each link is signed and lasts about a minute; the picture stays on screen once loaded.
type FetchUrl = (fileId: string) => Promise<string | null>;

interface ShotProps {
  fileId: string;
  number: number;
  fetchUrl: FetchUrl;
  onLoaded?: () => void;
}

function Shot({ fileId, number, fetchUrl, onLoaded }: ShotProps) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [large, setLarge] = useState(false);

  // Held in a ref: a parent that re-renders must not fetch the link again.
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;

  const load = useCallback(async () => {
    setFailed(false);
    const next = await fetchUrl(fileId);
    setUrl(next);
    setFailed(next === null);
    if (next) loaded.current?.();
  }, [fileId, fetchUrl]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <li>
      <p className="text-xs text-zinc-500">Screenshot {number}</p>
      {failed ? (
        <CtaButton type="button" variant="danger" className="min-h-[44px]" onClick={() => void load()}>
          Couldn&apos;t open it. Try again
        </CtaButton>
      ) : url ? (
        <button
          type="button"
          onClick={() => setLarge((v) => !v)}
          aria-label={large ? `Make screenshot ${number} smaller` : `Make screenshot ${number} larger`}
          className="mt-1 block w-full"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- a short-lived signed link, which next/image must not cache */}
          <img
            src={url}
            alt={`Payment screenshot ${number}`}
            className={`w-full rounded-xl border border-white/10 object-contain ${large ? "" : "max-h-[45vh]"}`}
            onError={() => {
              setUrl(null);
              setFailed(true);
            }}
          />
        </button>
      ) : (
        <p className="text-sm text-zinc-500">Loading…</p>
      )}
    </li>
  );
}

interface ProofViewerProps {
  fileIds: string[];
  /** Where the signed link comes from. The admin uses a different, logged route. Must be stable. */
  fetchUrl?: FetchUrl;
  onLoaded?: () => void;
}

export default function ProofViewer({ fileIds, fetchUrl = fetchProofUrl, onLoaded }: ProofViewerProps) {
  if (fileIds.length === 0) return <p className="text-sm text-zinc-500">The screenshots were removed after the retention period.</p>;
  return (
    <ul className="grid gap-3">
      {fileIds.map((id, i) => (
        <Shot key={id} fileId={id} number={i + 1} fetchUrl={fetchUrl} onLoaded={onLoaded} />
      ))}
    </ul>
  );
}
