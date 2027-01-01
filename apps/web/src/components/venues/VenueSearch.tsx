"use client";

import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';

import type { Venue } from '@repo/types';

import { formatTime12h } from '../../lib/formatTime';
import { dateLabel, type NextShow } from '../../lib/nextShow';
import { venueArea } from '../../lib/venueArea';
import { matchesVenueSearch } from '../../lib/venueSearch';
import { IconClose, IconMapPin, IconSearch } from '../icons/NavIcons';

export interface VenueResult {
  venue: Venue;
  next: NextShow | null;
}

interface VenueSearchProps {
  query: string;
  onQueryChange: (value: string) => void;
  /** Every venue, soonest show first. The panel does its own matching on the query. */
  results: VenueResult[];
}

const MAX_RESULTS = 5;

/** The login page's stage, shown for a venue that has no photo. */
const STAGE_IMAGE = '/login-background.jpg';

// The search bar and its panel: areas to tap, and matching venues with their next show. Typing also
// filters the page behind it. On a phone the open search covers the page below the top bar.
export function VenueSearch({ query, onQueryChange, results }: VenueSearchProps) {
  const router = useRouter();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const areas = [...new Set(results.map((r) => venueArea(r.venue)).filter(Boolean))].slice(0, 8);
  const matches = results.filter((r) => matchesVenueSearch(r.venue, query.trim())).slice(0, MAX_RESULTS);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  function change(value: string) {
    onQueryChange(value);
    setActive(-1);
    setOpen(true);
  }

  function close() {
    setOpen(false);
    setActive(-1);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      if (matches.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i === -1 && step === -1 ? matches.length - 1 : (i + step + matches.length) % matches.length));
    } else if (e.key === 'Enter') {
      const picked = open ? matches[active] : undefined;
      if (picked) router.push(`/venues/${picked.venue.id}`);
      else {
        close();
        input.current?.blur();
      }
    }
  }

  return (
    <div
      ref={root}
      onBlur={(e) => {
        // Tabbing out closes it; a press on something unfocusable inside the panel does not.
        if (e.relatedTarget && !root.current?.contains(e.relatedTarget as Node)) close();
      }}
      className={
        open
          ? 'max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:top-14 max-sm:z-40 max-sm:overflow-y-auto max-sm:bg-[#060c20] max-sm:p-4 sm:relative sm:z-30 sm:max-w-2xl'
          : 'relative sm:max-w-2xl'
      }
    >
      <div className="flex items-center gap-2">
        <div className="venue-search glass-panel relative flex h-14 min-w-0 flex-1 items-center rounded-xl">
          <IconSearch className="pointer-events-none ml-5 h-5 w-5 shrink-0 text-[#38bdf8]" />
          <input
            ref={input}
            type="text"
            role="combobox"
            aria-label="Search a venue or area"
            aria-expanded={open && matches.length > 0}
            aria-controls={`${id}-list`}
            aria-autocomplete="list"
            aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined}
            autoComplete="off"
            placeholder="Search a venue or area"
            value={query}
            onFocus={() => setOpen(true)}
            onClick={() => setOpen(true)}
            onChange={(e) => change(e.target.value)}
            onKeyDown={onKeyDown}
            className="h-full min-w-0 flex-1 bg-transparent px-4 text-base text-white caret-[#38bdf8] outline-none placeholder:text-zinc-400"
          />
          {query !== '' && (
            <button
              type="button"
              onClick={() => {
                change('');
                input.current?.focus();
              }}
              aria-label="Clear search"
              className="mr-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:text-white focus-visible:outline-2 focus-visible:outline-[#38bdf8]"
            >
              <IconClose className="h-4 w-4" />
            </button>
          )}
        </div>
        {open && (
          <button type="button" onClick={close} className="h-11 shrink-0 rounded-lg px-3 text-sm font-semibold text-[#38bdf8] sm:hidden">
            Done
          </button>
        )}
      </div>

      {/* With no match the page's own "No venues match" panel says so. A phone still needs the line
          below, because the open search covers the page there. */}
      <div
        hidden={!open}
        className={`search-panel mt-3 overflow-hidden rounded-xl text-white sm:absolute sm:inset-x-0 sm:top-full ${
          matches.length === 0 ? 'sm:hidden' : ''
        }`}
      >
        {areas.length > 0 && (
          <div className="border-b border-white/10 p-4">
            <p className="mb-2.5 text-sm text-zinc-400">Areas</p>
            <div className="flex flex-wrap gap-2">
              {areas.map((area) => {
                const on = query.trim().toLowerCase() === area.toLowerCase();
                return (
                  <button
                    key={area}
                    type="button"
                    aria-pressed={on}
                    onClick={() => change(on ? '' : area)}
                    className={`flex min-h-11 items-center gap-2 rounded-lg border px-3.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[#38bdf8] ${
                      on ? 'border-[#38bdf8] bg-[#38bdf8] text-black' : 'border-white/20 hover:border-[#38bdf8]'
                    }`}
                  >
                    <IconMapPin className="h-3.5 w-3.5 shrink-0" />
                    {area}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <ul id={`${id}-list`} role="listbox" aria-label="Venues" className="p-2">
          {matches.map(({ venue, next }, i) => (
            <li
              key={venue.id}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              onMouseLeave={() => setActive(-1)}
              onClick={() => router.push(`/venues/${venue.id}`)}
              className={`flex cursor-pointer items-center gap-4 rounded-lg p-2 ${i === active ? 'bg-white/10' : ''}`}
            >
              <span className="relative h-14 w-20 shrink-0 overflow-hidden rounded-md bg-[#131e3a]">
                <Image src={venue.photos?.[0] ?? STAGE_IMAGE} alt="" fill sizes="80px" unoptimized={Boolean(venue.photos?.[0])} className="object-cover" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-[family-name:var(--font-bebas)] text-xl leading-tight tracking-[0.02em]">{venue.name}</span>
                <span className="mt-0.5 block truncate text-sm text-zinc-400">
                  {next ? `${dateLabel(next.date, next.startTime)}, ${formatTime12h(next.startTime)} · ${next.price}` : 'No upcoming shows'}
                </span>
              </span>
            </li>
          ))}
        </ul>
        {matches.length === 0 && (
          <p className="px-4 pb-5 text-sm text-zinc-400" role="status">
            {results.length === 0 ? 'No venues to search yet.' : `Nothing matches “${query.trim()}”. Try a shorter name or another area.`}
          </p>
        )}
      </div>
    </div>
  );
}
