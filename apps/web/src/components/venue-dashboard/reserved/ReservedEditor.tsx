"use client";

import { useState } from "react";

import type { ReservedComedian } from "@repo/types";

import ComedianSocials from "@/components/ComedianSocials";
import CtaButton from "@/components/CtaButton";
import { searchComedian, type ReservedDraft } from "@/hooks/useReservedList";

import { ToggleCta } from "../SpotFormShared";

interface ReservedEditorProps {
  draft: ReservedDraft;
  /** False until the venue is approved: searching and adding are refused by the server. */
  canSearch: boolean;
  disabled?: boolean;
}

function Person({ person, children }: { person: ReservedComedian; children: React.ReactNode }) {
  return (
    <li className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-bold text-white">{person.name}</p>
          <p className="break-all text-xs text-zinc-400">{person.email}</p>
        </div>
        {children}
      </div>
      <ComedianSocials
        instagramUrl={person.instagram_url}
        xUrl={person.x_url}
        youtubeUrl={person.youtube_url}
        contactEmail={person.contact_email}
      />
    </li>
  );
}

// The "Allow all" switch, search by exact email, and the list. Edits are drafts: whoever renders
// this decides when they are saved. It may sit inside a form, so it has no form of its own.
export default function ReservedEditor({ draft, canSearch, disabled }: ReservedEditorProps) {
  const [email, setEmail] = useState("");
  // undefined: nothing searched yet. null: searched, no comedian with that address.
  const [match, setMatch] = useState<ReservedComedian | null | undefined>(undefined);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState("");

  const { list } = draft;
  if (!list) {
    return <p className={`text-sm ${draft.error ? "text-red-400" : "text-zinc-500"}`}>{draft.error || "Loading…"}</p>;
  }

  const onList = (id: string) => list.people.some((p) => p.comedian_id === id);

  async function search() {
    const typed = email.trim();
    if (!typed || !canSearch || isSearching) return;
    setIsSearching(true);
    setSearchError("");
    setMatch(undefined);
    const result = await searchComedian(typed);
    setIsSearching(false);
    if ("error" in result) {
      setSearchError(result.error);
      return;
    }
    setMatch(result.match);
  }

  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-5">
        <span className="text-sm text-zinc-200">Allow all comedians</span>
        <ToggleCta selected={list.allow_all} onClick={() => draft.setAllowAll(true)}>
          Yes
        </ToggleCta>
        <ToggleCta selected={!list.allow_all} onClick={() => draft.setAllowAll(false)}>
          No
        </ToggleCta>
      </div>

      <div className="flex flex-col gap-2">
        <label className="block text-sm text-zinc-200">
          Find a comedian by their full email address
          <input
            type="email"
            value={email}
            disabled={!canSearch}
            maxLength={254}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => {
              setEmail(e.target.value);
              setMatch(undefined);
              setSearchError("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void search();
              }
            }}
            className="mt-1.5 min-h-[44px] w-full rounded-xl border border-white/15 bg-zinc-900/80 px-3 text-sm text-white outline-none focus:border-[#38bdf8] disabled:opacity-40"
          />
        </label>
        <div>
          <CtaButton type="button" disabled={!canSearch || isSearching || !email.trim()} onClick={search}>
            {isSearching ? "Searching…" : "Search"}
          </CtaButton>
        </div>
        {!canSearch ? (
          <p className="text-xs text-zinc-500">You can add comedians once your venue is approved.</p>
        ) : null}
        {searchError ? <p className="text-sm text-red-400">{searchError}</p> : null}
        {match === null ? (
          <p className="text-sm text-zinc-400">No comedian account uses that email address.</p>
        ) : null}
        {match ? (
          <ul>
            <Person person={match}>
              {onList(match.comedian_id) ? (
                <CtaButton type="button" variant="danger" onClick={() => draft.remove(match.comedian_id)}>
                  Remove from List
                </CtaButton>
              ) : (
                <CtaButton type="button" onClick={() => draft.add(match)}>
                  Add to List
                </CtaButton>
              )}
            </Person>
          </ul>
        ) : null}
      </div>

      <div className={list.allow_all ? "opacity-50" : ""}>
        <p className="text-sm text-zinc-200">On the list ({list.people.length})</p>
        {list.allow_all ? <p className="text-xs text-zinc-400">Saved for when you switch “Allow all” off.</p> : null}
        {list.people.length === 0 ? (
          <p className="mt-1 text-xs text-zinc-500">No one yet.</p>
        ) : (
          <ul className="mt-2 flex max-h-72 flex-col gap-2 overflow-y-auto">
            {list.people.map((person) => (
              <Person key={person.comedian_id} person={person}>
                <CtaButton type="button" variant="danger" onClick={() => draft.remove(person.comedian_id)}>
                  Remove from List
                </CtaButton>
              </Person>
            ))}
          </ul>
        )}
      </div>
    </fieldset>
  );
}
