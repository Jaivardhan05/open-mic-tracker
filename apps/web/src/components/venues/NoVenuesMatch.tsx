"use client";

import { IconClose } from '../icons/NavIcons';

export interface ActiveFilter {
  label: string;
  onRemove: () => void;
}

interface NoVenuesMatchProps {
  /** The search text and every filter that is on. Empty when there are no venues at all. */
  filters: ActiveFilter[];
  onClear: () => void;
}

// An empty stage: the spotlight looks for someone, then settles on the free mic.
function EmptyStage() {
  return (
    <svg viewBox="0 0 280 260" className="h-44 w-auto md:h-60" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="nvm-beam" x1="140" y1="0" x2="140" y2="222" gradientUnits="userSpaceOnUse">
          <stop stopColor="#38bdf8" stopOpacity="0.6" />
          <stop offset="1" stopColor="#38bdf8" stopOpacity="0.06" />
        </linearGradient>
        <radialGradient id="nvm-pool">
          <stop stopColor="#38bdf8" stopOpacity="0.55" />
          <stop offset="1" stopColor="#38bdf8" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g className="stage-beam">
        <path d="M130 8h20l66 214H64z" fill="url(#nvm-beam)" />
        <ellipse cx="140" cy="224" rx="92" ry="17" fill="url(#nvm-pool)" />
      </g>
      <path d="M124 0h32l-5 14h-22z" fill="#131e3a" stroke="#ffffff" strokeOpacity="0.35" />
      <path d="M12 226h256" stroke="#ffffff" strokeOpacity="0.18" />
      <g stroke="#ffffff" strokeWidth="4" strokeLinecap="round">
        <path d="M140 134v86M116 222h48" />
        <path d="M126 122h28" />
      </g>
      <rect x="127" y="78" width="26" height="42" rx="13" fill="#ffffff" />
      <path d="M127 92h26M127 103h26" stroke="#060c20" strokeWidth="2" />
      <path d="M133 122h14l-3 14h-8z" fill="#ffffff" />
    </svg>
  );
}

/** Takes the place of the venue cards when the search and filters leave none. */
export function NoVenuesMatch({ filters, onClear }: NoVenuesMatchProps) {
  const filtered = filters.length > 0;

  return (
    <section className="glass-panel grid items-center gap-6 rounded-2xl px-6 py-8 md:grid-cols-[1fr_auto] md:gap-10 md:px-12 md:py-10">
      <div className="flex justify-center md:order-2">
        <EmptyStage />
      </div>

      <div className="text-center md:text-left">
        <div role="status">
          <h2 className="font-[family-name:var(--font-bebas)] text-4xl uppercase leading-none tracking-[0.04em] text-white md:text-5xl">
            {filtered ? 'No venues match' : 'No venues yet'}
          </h2>
          <p className="mt-3 text-base text-zinc-300">
            {filtered ? 'Try another search or turn off a filter.' : 'Venues appear here once they are approved.'}
          </p>
        </div>

        {filtered && (
          <>
            <ul className="mt-5 flex flex-wrap justify-center gap-2 md:justify-start">
              {filters.map(({ label, onRemove }) => (
                <li key={label} className="max-w-full">
                  <button
                    type="button"
                    onClick={onRemove}
                    aria-label={`Remove ${label}`}
                    className="group flex min-h-11 max-w-full items-center gap-2.5 rounded-full border border-white/20 bg-white/5 pl-4 pr-3.5 text-sm font-medium text-zinc-200 transition-colors hover:border-[#38bdf8] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#38bdf8]"
                  >
                    <span className="truncate">{label}</span>
                    <IconClose className="h-3 w-3 shrink-0 text-zinc-400 group-hover:text-[#38bdf8]" />
                  </button>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={onClear}
              className="btn-sweep mt-6 min-h-11 rounded-full bg-[#38bdf8] px-6 text-sm font-semibold text-black shadow-[inset_0_1px_1px_rgba(255,255,255,0.5)] transition-colors hover:bg-[#7dd3fc] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white motion-safe:active:scale-[0.97]"
            >
              Clear search and filters
            </button>
          </>
        )}
      </div>
    </section>
  );
}
