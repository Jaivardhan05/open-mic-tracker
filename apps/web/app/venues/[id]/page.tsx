"use client";

import { useEffect, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useParams } from 'next/navigation';

import type { Spot, Venue } from '@repo/types';

import Navbar from '../../../src/components/Navbar';
import Sidebar from '../../../src/components/Sidebar';
import CtaButton from '../../../src/components/CtaButton';
import { useAuth } from '@/context/AuthContext';
import { useLoginPrompt } from '@/components/LoginPrompt';
import { authorizedFetch } from '@/lib/apiClient';
import { SpotlightCard } from '../../../src/components/venues/SpotlightCard';
import { VenueSocialLinks } from '../../../src/components/venues/VenueSocialLinks';
import { DuesNotice } from '../../../src/components/venues/DuesNotice';
import { useMyDuesStatus } from '../../../src/hooks/useDues';
import { useReservedBlocked } from '../../../src/hooks/useReservedList';
import { useMySpotRequests } from '../../../src/hooks/useMySpotRequests';
import { describeCutoff, shortCutoff } from '../../../src/lib/cancelWindow';
import { formatDateOrdinal } from '../../../src/lib/formatDate';
import { formatTime12h } from '../../../src/lib/formatTime';

const SPOT_REQUEST_STATUS_LABEL: Record<string, string> = {
  pending: 'Requested',
  accepted: 'Accepted',
  waitlisted: 'Waitlisted',
  cancelled_by_venue: 'Cancelled by venue',
};

// Flat label/color per pool type — busking/non-busking unchanged, hosting
// added (flat yellow, matching the same convention used on the venue-
// producer dashboard's Add Show modal / VenueShowCard).
const SPOT_TYPE_LABEL: Record<Spot['spot_type'], string> = {
  busking: 'Busking',
  non_busking: 'Non-Busking',
  hosting: 'Hosting',
};
const SPOT_TYPE_COLOR_CLASS: Record<Spot['spot_type'], string> = {
  busking: 'text-[#38BDF8]',
  non_busking: 'text-[#F472B6]',
  hosting: 'text-[#FACC15]',
};

export default function VenueDetailPage() {
  const { user, isLoading: isAuthLoading } = useAuth();
  const params = useParams();
  const id = params.id as string;

  const [venue, setVenue] = useState<Venue | null>(null);
  const [spots, setSpots] = useState<Spot[]>([]);
  const [isFetching, setIsFetching] = useState(true);
  const [error, setError] = useState('');
  const { spotRequests, applyToSpot } = useMySpotRequests({ enabled: !!user });
  const askToLogIn = useLoginPrompt();
  const [applyingSpotId, setApplyingSpotId] = useState<string | null>(null);
  const [applyError, setApplyError] = useState('');
  const { status: dues, reload: reloadDues } = useMyDuesStatus(user?.role === 'comedian' ? id : null);
  const blocked = !!user && dues?.blocked === true;
  const reserved = useReservedBlocked(user?.role === 'comedian' ? id : null);

  // The contact details are not part of the public venue; they need a login.
  const [contact, setContact] = useState<Pick<Venue, 'contact_email' | 'contact_phone'> | null>(null);
  const userId = user?.id;
  useEffect(() => {
    setContact(null);
    if (!userId || !id) return;
    let cancelled = false;
    authorizedFetch(`/api/venues/${encodeURIComponent(id)}/contact`)
      .then(async (res) => {
        if (res.ok && !cancelled) setContact(await res.json());
      })
      .catch(() => {
        // The card shows "Not linked" until the page is loaded again.
      });
    return () => {
      cancelled = true;
    };
  }, [userId, id]);

  useEffect(() => {
    if (!id) return;

    async function fetchVenue() {
      setIsFetching(true);
      try {
        const res = await fetch(`/api/venues/${id}`);
        if (!res.ok) {
          setError('Venue not found.');
          return;
        }
        const data: { venue: Venue; spots?: Spot[] } = await res.json();
        setVenue(data.venue);
        setSpots(data.spots ?? []);
      } catch {
        setError('Failed to load venue.');
      } finally {
        setIsFetching(false);
      }
    }

    void fetchVenue();
  }, [id]);

  if (isAuthLoading) {
    return (
      <div className="min-h-screen bg-zinc-950 flex items-center justify-center">
        <div className="text-zinc-500 text-sm">Loading...</div>
      </div>
    );
  }

  async function handleApply(spotId: string) {
    if (!user) {
      askToLogIn();
      return;
    }
    setApplyingSpotId(spotId);
    setApplyError('');
    const result = await applyToSpot(spotId);
    if (!result.success) {
      setApplyError(result.error ?? 'Failed to apply to spot');
      // The refusal may be a bill that became overdue since the page was opened.
      void reloadDues();
      reserved.reload();
    }
    setApplyingSpotId(null);
  }

  return (
    <>
      <style>{`
        .content-glass {
          backdrop-filter: blur(40px) saturate(120%);
          -webkit-backdrop-filter: blur(40px) saturate(120%);
        }
        .spotlight-card-wrap:hover .content-glass {
          border-color: rgba(255, 255, 255, 0.26);
          transition: border-color 0.3s ease;
        }
      `}</style>

    <div className="layout-root">
      <Navbar />
      <div className="flex">
        <Sidebar onFilter={() => {}} />

        <main
          className="main-content-glass sidebar-content-margin lg:ml-[var(--sidebar-w)] overflow-y-auto w-full"
          style={{ height: 'calc(100dvh - 3.5rem)', marginTop: '3.5rem' }}
        >
          <div className="px-4 md:px-8 py-8">
          <div className="mb-6">
            <Link
              href="/venues"
              className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-white transition-colors duration-200"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M10 4L6 8l4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              All Venues
            </Link>
          </div>

          {isFetching ? (
            <div className="flex justify-center mt-20">
              <div className="animate-spin w-8 h-8 rounded-full border-2 border-zinc-700 border-t-[#38bdf8]" />
            </div>
          ) : error ? (
            <div className="text-center text-red-400 mt-20">{error}</div>
          ) : venue ? (
            <div className="max-w-3xl mx-auto">
              <SpotlightCard className="rounded-2xl overflow-hidden mb-6">
                <div className="relative aspect-video w-full">
                  <Image
                    src={venue.photos?.[0] ?? `https://picsum.photos/seed/${venue.id}/800/450`}
                    alt={venue.name}
                    fill
                    sizes="(max-width: 768px) 100vw, 768px"
                    unoptimized
                    className="object-cover"
                  />
                </div>

                <div className="p-6">
                  <h1 className="text-2xl font-bold text-white mb-1">{venue.name}</h1>
                  <p className="text-zinc-400 text-sm mb-1">{venue.address}</p>
                  <p className="text-zinc-500 text-xs mb-4">{venue.city}</p>

                  {venue.description ? (
                    <p className="text-zinc-300 text-sm leading-relaxed">{venue.description}</p>
                  ) : null}
                </div>
              </SpotlightCard>

              <h2 className="text-lg font-bold text-white mb-4">Open Spots</h2>
              {user && dues?.blocked ? <DuesNotice status={dues} /> : null}
              {applyError ? <p className="mb-4 text-sm text-red-400">{applyError}</p> : null}

              {spots.length > 0 && typeof venue.cancel_cutoff_hours === 'number' ? (
                <p className="mb-4 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-xs leading-relaxed text-zinc-400">
                  <span className="font-semibold text-zinc-200">Cancelling:</span> once this venue accepts you,
                  you can cancel {describeCutoff(venue.cancel_cutoff_hours)}. After that the spot can&apos;t be
                  cancelled here and you&apos;d have to contact the venue. The window is fixed at the moment
                  you&apos;re accepted. Requests that are still waiting can be cancelled any time.
                </p>
              ) : null}

              {spots.length === 0 ? (
                <p className="text-zinc-500 text-sm">No open spots at this venue.</p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {spots.map((spot) => {
                    const existingRequest = spotRequests.find(
                      (r) => r.spot_id === spot.id && r.status !== 'cancelled_by_comedian'
                    );
                    return (
                      <SpotlightCard key={spot.id} className="rounded-xl p-4">
                        <div className="flex items-center justify-between mb-2">
                          <span className={`text-xs font-medium ${SPOT_TYPE_COLOR_CLASS[spot.spot_type]}`}>
                            {SPOT_TYPE_LABEL[spot.spot_type]}
                          </span>
                          <span className="text-xs font-medium text-white">
                            {spot.available_spots} spots left
                          </span>
                        </div>

                        <p className="text-white text-sm font-semibold mb-0.5">
                          {formatTime12h(spot.start_time)} – {formatTime12h(spot.end_time)}
                        </p>
                        <p className="text-zinc-500 text-xs">{formatDateOrdinal(spot.date)}</p>
                        {typeof venue.cancel_cutoff_hours === 'number' ? (
                          <p className="mt-1 text-zinc-500 text-[11px]">
                            Once accepted, cancel {shortCutoff(venue.cancel_cutoff_hours)}
                          </p>
                        ) : null}

                        <div className="mt-3 flex items-center justify-between">
                          <span className="text-white text-sm font-bold">
                            {spot.price ? `₹${spot.price}` : 'Free'}
                          </span>
                          {existingRequest ? (
                            <span className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-zinc-600 text-zinc-400">
                              {SPOT_REQUEST_STATUS_LABEL[existingRequest.status] ?? existingRequest.status}
                            </span>
                          ) : user && !blocked && reserved.blocked.has(spot.id) ? (
                            <span className="text-right text-xs font-semibold text-zinc-400">
                              You cannot apply for these yet
                            </span>
                          ) : (
                            <CtaButton
                              type="button"
                              disabled={blocked || applyingSpotId === spot.id || spot.available_spots <= 0}
                              onClick={() => handleApply(spot.id)}
                            >
                              {blocked ? 'Blocked' : applyingSpotId === spot.id ? 'Applying…' : 'Apply'}
                            </CtaButton>
                          )}
                        </div>
                      </SpotlightCard>
                    );
                  })}
                </div>
              )}

              <VenueSocialLinks
                venue={contact ? { ...venue, ...contact } : venue}
                locked={!user}
                onLocked={() => askToLogIn()}
              />
            </div>
          ) : null}
          </div>
        </main>
      </div>
    </div>
    </>
  );
}
