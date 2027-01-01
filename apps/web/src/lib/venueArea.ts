import type { Venue } from '@repo/types';

/** Written into a new venue's address at sign-up, until the owner fills it in. */
const NO_ADDRESS = 'To be updated';

/** The address to show, or '' while the owner has not given one. */
export function venueAddress(venue: Venue): string {
  return !venue.address || venue.address === NO_ADDRESS ? '' : venue.address;
}

/**
 * The neighbourhood in a free-text address: the last part that is not the city, state, country or
 * a PIN code. '' when there is no clear one, so nothing wrong is offered.
 */
export function venueArea(venue: Venue): string {
  const parts = venueAddress(venue)
    .split(',')
    .map((p) => p.replace(/[-–]?\s*\d{6}\b/g, '').trim())
    .filter(Boolean);
  const wide = new Set(['delhi', 'new delhi', 'ncr', 'delhi ncr', 'india', 'haryana', 'uttar pradesh', String(venue.city ?? '').toLowerCase()]);
  const area = parts.filter((p) => !wide.has(p.toLowerCase())).pop() ?? '';
  return area.length <= 28 && !/\d/.test(area.slice(0, 1)) ? area : '';
}
