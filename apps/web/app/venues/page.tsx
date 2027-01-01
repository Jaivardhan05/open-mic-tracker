"use client";

import { useEffect, useMemo, useState } from 'react';

import type { Show, Venue } from '@repo/types';

import Navbar from '../../src/components/Navbar';
import Sidebar from '../../src/components/Sidebar';
import { useAuth } from '@/context/AuthContext';
import { FilterPills, type SpotTypeFilter } from '../../src/components/venues/FilterPills';
import { VenueListCard } from '../../src/components/venues/VenueListCard';
import { useVisible } from '../../src/hooks/useVisible';
import { NoVenuesMatch, type ActiveFilter } from '../../src/components/venues/NoVenuesMatch';
import { VenueSearch } from '../../src/components/venues/VenueSearch';
import { localISO, nextShow, upcomingShows } from '../../src/lib/nextShow';
import { matchesVenueSearch } from '../../src/lib/venueSearch';

export default function VenuesPage() {
  const { isLoading } = useAuth();

  const [venues, setVenues] = useState<Venue[]>([]);
  const [shows, setShows] = useState<Show[]>([]);
  const [isFetching, setIsFetching] = useState(true);
  const [error, setError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterSpotType, setFilterSpotType] = useState<SpotTypeFilter>('all');
  const [filterCity, setFilterCity] = useState('all');
  const [filterFreeOnly, setFilterFreeOnly] = useState(false);
  const [filterTonightOnly, setFilterTonightOnly] = useState(false);

  const [gridRef, gridVisible] = useVisible(0.05);

  useEffect(() => {
    async function fetchAll() {
      setIsFetching(true);
      try {
        const [venuesRes, showsRes, spotsRes] = await Promise.all([
          fetch('/api/venues'),
          fetch('/api/shows'),
          fetch('/api/spots'),
        ]);
        const venuesData = await venuesRes.json();
        const showsData = await showsRes.json();
        const spotsData = await spotsRes.json();
        setVenues(Array.isArray(venuesData) ? venuesData : []);
        setShows([
          ...(Array.isArray(showsData) ? showsData : []),
          ...(Array.isArray(spotsData) ? spotsData : []),
        ]);
      } catch {
        setError('Failed to load venues.');
      } finally {
        setIsFetching(false);
      }
    }
    void fetchAll();
  }, []);

  const cities = useMemo(
    () => Array.from(new Set(venues.map((v) => v.city).filter(Boolean))),
    [venues],
  );

  const today = localISO();

  // One show has to meet every show filter that is on.
  const showFilterOn = filterSpotType !== 'all' || filterFreeOnly || filterTonightOnly;
  const showMatches = (s: Show) =>
    (filterSpotType === 'all' || s.spot_type === filterSpotType) &&
    (!filterFreeOnly || Number(s.charge ?? 0) === 0) &&
    (!filterTonightOnly || String(s.date).slice(0, 10) === today);

  const showsOf = (venue: Venue) => shows.filter((s) => s.venue_id === venue.id);
  const filteredVenues = venues.filter(
    (v) =>
      matchesVenueSearch(v, searchQuery.trim()) &&
      (filterCity === 'all' || v.city === filterCity) &&
      (!showFilterOn || upcomingShows(showsOf(v)).some(showMatches)),
  );

  // For the search panel: every venue, soonest show first, those with nothing coming up last.
  const searchable = venues
    .map((venue) => ({ venue, next: nextShow(showsOf(venue), () => true) }))
    .sort((a, b) => {
      const key = ({ next }: typeof a) => (next ? `${next.date.slice(0, 10)} ${next.startTime}` : '9999');
      return key(a).localeCompare(key(b));
    });

  const activeFilters: ActiveFilter[] = [
    ...(searchQuery.trim() ? [{ label: `“${searchQuery.trim()}”`, onRemove: () => setSearchQuery('') }] : []),
    ...(filterSpotType !== 'all'
      ? [{ label: filterSpotType === 'busking' ? 'Busking' : 'Non-Busking', onRemove: () => setFilterSpotType('all') }]
      : []),
    ...(filterFreeOnly ? [{ label: 'Free', onRemove: () => setFilterFreeOnly(false) }] : []),
    ...(filterTonightOnly ? [{ label: 'Tonight', onRemove: () => setFilterTonightOnly(false) }] : []),
    ...(filterCity !== 'all' ? [{ label: filterCity, onRemove: () => setFilterCity('all') }] : []),
  ];

  function handleSidebarFilter(query: string) {
    if (query === 'busking spots') setFilterSpotType('busking');
    else if (query === 'free spots') setFilterFreeOnly(true);
    else if (query === 'spots tonight') setFilterTonightOnly(true);
  }

  const subtitle =
    filterCity !== 'all'
      ? `${filteredVenues.length} venues in ${filterCity}`
      : cities.length <= 1
      ? `${filteredVenues.length} venues${cities[0] ? ` in ${cities[0]}` : ''}`
      : `${filteredVenues.length} venues across ${cities.length} cities`;

  if (isLoading) {
    return (
      <div className="min-h-screen bg-zinc-950 flex items-center justify-center">
        <div className="text-zinc-500 text-sm">Loading...</div>
      </div>
    );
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
          <Sidebar onFilter={handleSidebarFilter} />

          <main
            className="main-content-glass sidebar-content-margin lg:ml-[var(--sidebar-w)] overflow-y-auto w-full"
            style={{ height: 'calc(100dvh - 3.5rem)', marginTop: '3.5rem' }}
          >
            <div className="px-4 md:px-8 py-8 max-w-7xl mx-auto">
              <div className="mb-8">
                <h1 className="text-3xl font-bold text-white">All Venues</h1>
                <p className="brand-delhi mt-1" style={{ color: '#38bdf8', fontSize: '1.05rem' }}>
                  {subtitle}
                </p>
              </div>

              <div className="flex flex-col gap-4 mb-8">
                <VenueSearch query={searchQuery} onQueryChange={setSearchQuery} results={searchable} />

                <FilterPills
                  spotType={filterSpotType}
                  onSpotTypeChange={setFilterSpotType}
                  freeOnly={filterFreeOnly}
                  onFreeOnlyToggle={() => setFilterFreeOnly((v) => !v)}
                  tonightOnly={filterTonightOnly}
                  onTonightOnlyToggle={() => setFilterTonightOnly((v) => !v)}
                  cities={cities}
                  city={filterCity}
                  onCityChange={setFilterCity}
                />
              </div>

              {isFetching ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-5">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="content-glass rounded-2xl overflow-hidden animate-pulse">
                      <div className="aspect-video bg-white/5" />
                      <div className="p-4 space-y-3">
                        <div className="h-4 bg-white/5 rounded w-3/4" />
                        <div className="h-3 bg-white/5 rounded w-1/2" />
                        <div className="h-3 bg-white/5 rounded w-1/3" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : error ? (
                <div className="text-center text-red-400 mt-20">{error}</div>
              ) : filteredVenues.length === 0 ? (
                <NoVenuesMatch
                  filters={activeFilters}
                  onClear={() => activeFilters.forEach((f) => f.onRemove())}
                />
              ) : (
                <div
                  ref={gridRef}
                  className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-5"
                >
                  {filteredVenues.map((venue, index) => {
                    const venueShows = shows.filter((s) => s.venue_id === venue.id);
                    return (
                      <VenueListCard
                        key={venue.id}
                        venue={venue}
                        shows={venueShows}
                        index={index}
                        visible={gridVisible}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          </main>
        </div>
      </div>
    </>
  );
}
