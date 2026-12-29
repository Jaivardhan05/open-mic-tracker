"use client";

import { useState } from "react";

import CtaButton from "@/components/CtaButton";
import { saveReservedList, useReservedDraft, VENUE_LIST_URL } from "@/hooks/useReservedList";

import ReservedEditor from "./ReservedEditor";

// The venue's list on the dashboard: what shows published from now on will copy.
export default function ReservedSection({ canSearch, onSaved }: { canSearch: boolean; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const draft = useReservedDraft(open ? VENUE_LIST_URL : null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleSave() {
    if (!draft.change) return;
    setError("");
    setIsSaving(true);
    const result = await saveReservedList(VENUE_LIST_URL, draft.change);
    setIsSaving(false);
    if (!result.success) {
      setError(result.error ?? "Couldn't save the list");
      return;
    }
    draft.reload();
    onSaved();
  }

  return (
    <section className="mt-8 px-4 md:px-6" aria-labelledby="reserved-heading">
      <div className="glass-panel rounded-2xl p-5">
        <h2
          id="reserved-heading"
          className="font-[family-name:var(--font-bebas)] text-2xl uppercase tracking-[0.04em] text-white"
        >
          Reserved comedians
        </h2>
        <p className="mt-1 text-sm text-zinc-400">
          Busking spots are open to everyone. Choose who can apply for hosting and non-busking spots. Applies to
          shows you publish from now on; to change a published show, edit that show.
        </p>

        <div className="mt-4">
          {open ? (
            <>
              <ReservedEditor draft={draft} canSearch={canSearch} disabled={isSaving} />
              <div className="mt-4">
                <CtaButton type="button" disabled={!draft.change || isSaving} onClick={handleSave}>
                  {isSaving ? "Saving…" : "Save list"}
                </CtaButton>
              </div>
            </>
          ) : (
            <CtaButton type="button" onClick={() => setOpen(true)}>
              Manage list
            </CtaButton>
          )}
        </div>
        {error ? <p className="mt-2 text-sm text-red-400">{error}</p> : null}
      </div>
    </section>
  );
}
