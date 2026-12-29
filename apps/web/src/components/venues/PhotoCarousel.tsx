"use client";

import Image from 'next/image';
import Link from 'next/link';
import { useRef, useState } from 'react';

interface PhotoCarouselProps {
  photos: string[];
  alt: string;
  href: string;
}

const ARROW =
  'absolute top-1/2 z-10 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38bdf8] disabled:hidden';

function Chevron({ left }: { left: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
      <path d={left ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// The photos of a venue card: swipe (native scroll snapping), arrows and dots. Nothing moves by
// itself. Only the slides link to the venue; the arrows sit outside the links, so using them never
// opens it. Photos after the cover are fetched only once the visitor starts to look through them.
export function PhotoCarousel({ photos, alt, href }: PhotoCarouselProps) {
  const track = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [seen, setSeen] = useState(0);
  const many = photos.length > 1;

  /** Loads the slides up to the one after `i`. */
  const reveal = (i: number) => setSeen((s) => Math.max(s, i + 1));

  function onScroll() {
    const el = track.current;
    if (!el || el.clientWidth === 0) return;
    const i = Math.round(el.scrollLeft / el.clientWidth);
    setIndex(i);
    reveal(i);
  }

  function go(to: number) {
    const el = track.current;
    if (!el) return;
    reveal(to);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ left: to * el.clientWidth, behavior: reduced ? 'auto' : 'smooth' });
  }

  return (
    <>
      <div
        ref={track}
        onScroll={onScroll}
        onPointerDown={() => reveal(index)}
        className="flex h-full w-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {photos.map((url, i) => (
          <Link key={url} href={href} tabIndex={-1} aria-hidden="true" className="relative h-full w-full shrink-0 snap-center snap-always">
            {i <= seen ? (
              <Image
                src={url}
                alt={i === 0 ? alt : ''}
                fill
                sizes="(max-width: 640px) 100vw, (max-width: 1280px) 50vw, 33vw"
                unoptimized
                className="object-cover"
              />
            ) : null}
          </Link>
        ))}
      </div>

      {many ? (
        <>
          <button type="button" className={`${ARROW} left-2`} onClick={() => go(index - 1)} disabled={index === 0} aria-label="Previous photo">
            <Chevron left />
          </button>
          <button
            type="button"
            className={`${ARROW} right-2`}
            onClick={() => go(index + 1)}
            disabled={index >= photos.length - 1}
            aria-label="Next photo"
          >
            <Chevron left={false} />
          </button>
          <div className="pointer-events-none absolute bottom-3 right-3 z-10 flex gap-1.5 rounded-full bg-black/45 px-2 py-1.5">
            <span className="sr-only">
              Photo {index + 1} of {photos.length}
            </span>
            {photos.map((url, i) => (
              <span key={url} aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${i === index ? 'bg-white' : 'bg-white/40'}`} />
            ))}
          </div>
        </>
      ) : null}
    </>
  );
}
