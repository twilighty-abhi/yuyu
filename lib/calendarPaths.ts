/*
 * Public paths of the calendar feeds and .ics downloads (docs/FEATURES.md,
 * "Calendar feeds"; docs/ROUTES.md). Pure: shared by pages, the proxy and
 * tests. The proxy rewrites each public path to its route handler under
 * /api/calendar/ (calendarFeedRewrite), so:
 *
 * - `/cal/{token}.ics` needs no `app/cal` folder, which would shadow the
 *   event pages of an organisation that already holds the slug `cal`;
 * - the feeds answer with their own caching and content headers rather than
 *   the page headers, and have their own rate-limit bucket.
 */

/** Personal feed tokens: 32 random bytes, base64url (lib/calendarFeedToken.ts). */
export const PERSONAL_FEED_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const SLUG = "[a-z0-9]+(?:-[a-z0-9]+)*";
const ID = "[A-Za-z0-9_-]{1,64}";

export function isPersonalFeedTokenShape(value: string): boolean {
  return PERSONAL_FEED_TOKEN_PATTERN.test(value);
}

export function organisationFeedPath(orgSlug: string) {
  return `/${orgSlug}/calendar.ics`;
}

export function programmeFeedPath(orgSlug: string, eventSlug: string) {
  return `/${orgSlug}/${eventSlug}/schedule.ics`;
}

export function eventCalendarPath(orgSlug: string, eventSlug: string) {
  return `/${orgSlug}/${eventSlug}/event.ics`;
}

export function instanceCalendarPath(orgSlug: string, instanceId: string) {
  return `/${orgSlug}/i/${instanceId}/event.ics`;
}

/** The personal feed. The token is a bearer capability: never log or show it outside its owner's account. */
export function personalFeedPath(token: string) {
  return `/cal/${token}.ics`;
}

/** A ticket's own .ics download; like the ticket image, it is reached through the ticket token. */
export function ticketCalendarPath(ticketToken: string) {
  return `/api/ticket/${ticketToken}/calendar`;
}

const REWRITES: Array<[RegExp, (match: RegExpMatchArray) => string]> = [
  [new RegExp(`^/cal/([A-Za-z0-9_-]{43})\\.ics$`), (m) => `/api/calendar/personal/${m[1]}`],
  [new RegExp(`^/(${SLUG})/calendar\\.ics$`), (m) => `/api/calendar/organisation/${m[1]}`],
  [new RegExp(`^/(${SLUG})/i/(${ID})/event\\.ics$`), (m) => `/api/calendar/instance/${m[1]}/${m[2]}`],
  [new RegExp(`^/(${SLUG})/(${SLUG})/schedule\\.ics$`), (m) => `/api/calendar/programme/${m[1]}/${m[2]}`],
  [new RegExp(`^/(${SLUG})/(${SLUG})/event\\.ics$`), (m) => `/api/calendar/event/${m[1]}/${m[2]}`],
];

/**
 * The internal route for a public calendar path, or null. `decodedPath` is
 * the percent-decoded path with its case kept (the personal token is
 * case-sensitive; slugs are always lower case, so `/Acme/calendar.ics` is not
 * a feed and gets the ordinary not-found page).
 */
export function calendarFeedRewrite(decodedPath: string): string | null {
  for (const [pattern, target] of REWRITES) {
    const match = decodedPath.match(pattern);
    if (match) return target(match);
  }
  return null;
}
