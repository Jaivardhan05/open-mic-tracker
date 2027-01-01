import type { Show } from '@repo/types';

export interface NextShow {
  date: string;
  startTime: string;
  types: string[];
  spots: number;
  price: string;
}

const TYPE_LABELS: Record<string, string> = { busking: 'Busking', non_busking: 'Non-Busking', hosting: 'Hosting' };

/** A date as YYYY-MM-DD in the visitor's own time zone. */
export function localISO(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function dateLabel(iso: string, startTime = ''): string {
  const day = iso.slice(0, 10);
  const now = new Date();
  if (day === localISO(now)) return startTime && startTime < '17:00' ? 'Today' : 'Tonight';
  if (day === localISO(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))) return 'Tomorrow';
  return new Date(`${day}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
}

/** Shows from today on, soonest first. */
export function upcomingShows(shows: Show[]): Show[] {
  const today = localISO();
  return shows.filter((s) => String(s.date).slice(0, 10) >= today).sort((a, b) => showKey(a).localeCompare(showKey(b)));
}

/** Sort key of a show: its date, then its start time. */
export const showKey = (s: Show) => `${String(s.date).slice(0, 10)} ${s.start_time ?? ''}`;

/**
 * The soonest upcoming time at a venue. Spots that share a date and start time are one show.
 * `matches` narrows it to what the visitor filtered for, so the card agrees with the filters.
 */
export function nextShow(shows: Show[], matches: (s: Show) => boolean): NextShow | null {
  const upcoming = upcomingShows(shows);
  const first = upcoming.find(matches);
  if (!first) return null;

  const key = showKey(first);
  const together = upcoming.filter((s) => showKey(s) === key && matches(s));
  const charges = together.map((s) => Number(s.charge ?? 0));
  const low = Math.min(...charges);
  const high = Math.max(...charges);
  const price = low === high ? (low === 0 ? 'Free' : `₹${low}`) : `${low === 0 ? 'Free' : `₹${low}`} to ₹${high}`;

  return {
    date: String(first.date),
    startTime: String(first.start_time ?? ''),
    types: [...new Set(together.map((s) => TYPE_LABELS[s.spot_type] ?? s.spot_type))],
    spots: together.reduce((sum, s) => sum + Number(s.available_spots ?? 0), 0),
    price,
  };
}
