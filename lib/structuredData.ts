import { EventStatus } from "@prisma/client";
import { hasPlainUploadPath } from "@/lib/uploadUrl";
import { safeHttpUrl } from "@/lib/safeHttpUrl";
import { safeTimeZone, zonedIsoWithOffset } from "@/lib/timeZone";

/*
 * Event structured data (docs/FEATURES.md, "Structured data for search
 * engines"): schema.org JSON-LD for public pages that search engines may
 * index. These builders are pure: each page decides whether the page is
 * indexable (`shouldIndexPublicEvent`, a published group, never a preview) and
 * passes only what the page itself already shows. Nothing here reads the
 * database, and nothing here ever takes a ticket, check-in, certificate or
 * other bearer link, an online event's meeting link, an email address or a
 * registration count.
 */

export type JsonLd = Record<string, unknown>;

const SCHEMA = "https://schema.org";
/** Long descriptions are cut: the page itself carries the full text. */
export const STRUCTURED_DESCRIPTION_MAX = 1000;
/** A group with many events lists at most this many as sub-events. */
export const STRUCTURED_SUB_EVENTS_MAX = 100;
/** Performers listed for one event or session. */
export const STRUCTURED_PERFORMERS_MAX = 100;

/**
 * JSON for an inline `<script type="application/ld+json">`. `JSON.stringify`
 * alone would let a title containing `</script>` end the element, so every
 * character that HTML or a JavaScript parser treats specially is written as a
 * JSON unicode escape, which leaves the parsed value unchanged.
 */
export function serializeJsonLd(data: JsonLd): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Plain text on one line, cut at a word boundary with an ellipsis when too long. */
export function plainTextSummary(text: string, max = STRUCTURED_DESCRIPTION_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** An absolute address on this site for a path that starts with "/". */
export function absoluteUrl(origin: string, path: string): string {
  return `${origin.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * An uploaded image (cover or logo) as an absolute address on this site, or
 * null. Only plain upload delivery paths are used, rebased on the current
 * origin so a stored value saved under an older address still resolves.
 */
export function absoluteImageUrl(origin: string, value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || !hasPlainUploadPath(trimmed)) return null;
  if (trimmed.startsWith("/")) return absoluteUrl(origin, trimmed);
  // An old or hand-edited value can pass the path check with a host the URL
  // parser refuses: leave the image out rather than fail the public page.
  try {
    return absoluteUrl(origin, new URL(trimmed).pathname);
  } catch {
    return null;
  }
}

/** A date with the event's own UTC offset, e.g. `2027-03-14T09:00:00+05:30`. */
export function structuredDate(value: Date | string, timeZone: string): string {
  return zonedIsoWithOffset(typeof value === "string" ? new Date(value) : value, safeTimeZone(timeZone));
}

/** Path segments are encoded the same way as the rest of the app's public links. */
function segment(value: string): string {
  return encodeURIComponent(value);
}

export const publicPaths = {
  organisation: (orgSlug: string) => `/${segment(orgSlug)}`,
  event: (orgSlug: string, eventSlug: string) => `/${segment(orgSlug)}/${segment(eventSlug)}`,
  session: (orgSlug: string, eventSlug: string, sessionSlug: string) =>
    `/${segment(orgSlug)}/${segment(eventSlug)}/sessions/${segment(sessionSlug)}`,
  speaker: (orgSlug: string, eventSlug: string, speakerSlug: string) =>
    `/${segment(orgSlug)}/${segment(eventSlug)}/speakers/${segment(speakerSlug)}`,
  seriesDate: (orgSlug: string, instanceId: string) => `/${segment(orgSlug)}/i/${segment(instanceId)}`,
  group: (orgSlug: string, groupSlug: string) => `/${segment(orgSlug)}/g/${segment(groupSlug)}`,
};

export type StructuredOrganisation = {
  name: string;
  slug: string;
  description?: string;
  logoUrl?: string | null;
};

export type StructuredPerformer = { name: string; slug: string };

/** Where the event happens, as the public page shows it. */
export type StructuredPlace = {
  isOnline: boolean;
  /** The venue text. Ignored for online events, whose location is the private meeting link. */
  location: string;
  mapLinkUrl?: string | null;
};

export type StructuredEvent = {
  title: string;
  slug: string;
  description: string;
  status: EventStatus;
  start: Date | string;
  end: Date | string;
  timezone: string;
  coverImageUrl?: string | null;
  place: StructuredPlace;
  /** True when every place is taken (the page's own "full" rule). Sessions carry no offer. */
  full?: boolean;
  /**
   * False when the page offers no way to register (`eventPageTakesRegistration`):
   * no offer is claimed then. Defaults to true.
   */
  registrationOpen?: boolean;
  /** Where registering happens when it isn't the event page (a published group page path). */
  registrationPath?: string | null;
  performers?: readonly StructuredPerformer[];
  /** A published group this event belongs to. */
  group?: { title: string; slug: string } | null;
};

const ATTENDANCE = {
  offline: `${SCHEMA}/OfflineEventAttendanceMode`,
  online: `${SCHEMA}/OnlineEventAttendanceMode`,
  mixed: `${SCHEMA}/MixedEventAttendanceMode`,
} as const;

/** Yuyu events are scheduled or cancelled; cancelled events are never public today, but say so if one is. */
export function structuredEventStatus(status: EventStatus): string {
  return status === EventStatus.CANCELLED ? `${SCHEMA}/EventCancelled` : `${SCHEMA}/EventScheduled`;
}

function organizer(origin: string, organisation: StructuredOrganisation): JsonLd {
  return { "@type": "Organization", name: organisation.name, url: absoluteUrl(origin, publicPaths.organisation(organisation.slug)) };
}

function offer(url: string, full: boolean): JsonLd {
  return {
    "@type": "Offer",
    // Yuyu events are always free (AGENTS.md): no currency is ever involved.
    price: 0,
    availability: full ? `${SCHEMA}/SoldOut` : `${SCHEMA}/InStock`,
    url,
  };
}

/**
 * The attendance mode and location of one place. An online event's location
 * field holds its meeting link, which the public page never shows, so the
 * virtual location points at the event page instead.
 */
function placeFields(place: StructuredPlace, pageUrl: string): JsonLd {
  if (place.isOnline) {
    return { eventAttendanceMode: ATTENDANCE.online, location: { "@type": "VirtualLocation", url: pageUrl } };
  }
  const venue = place.location.trim();
  const fields: JsonLd = { eventAttendanceMode: ATTENDANCE.offline };
  if (venue) {
    const map = safeHttpUrl(place.mapLinkUrl);
    fields.location = { "@type": "Place", name: venue, address: venue, ...(map ? { hasMap: map } : {}) };
  }
  return fields;
}

function performers(origin: string, orgSlug: string, eventSlug: string, list: readonly StructuredPerformer[] | undefined): JsonLd | null {
  const people = (list ?? []).filter((person) => person.name.trim()).slice(0, STRUCTURED_PERFORMERS_MAX);
  if (people.length === 0) return null;
  return {
    performer: people.map((person) => ({
      "@type": "Person",
      name: person.name.trim(),
      url: absoluteUrl(origin, publicPaths.speaker(orgSlug, eventSlug, person.slug)),
    })),
  };
}

function withDescription(text: string): JsonLd {
  const description = plainTextSummary(text);
  return description ? { description } : {};
}

function withImage(origin: string, value: string | null | undefined): JsonLd {
  const image = absoluteImageUrl(origin, value);
  return image ? { image: [image] } : {};
}

/** The event page: a schema.org `Event`. */
export function eventJsonLd(origin: string, organisation: StructuredOrganisation, event: StructuredEvent): JsonLd {
  const url = absoluteUrl(origin, publicPaths.event(organisation.slug, event.slug));
  return {
    "@context": SCHEMA,
    "@type": "Event",
    name: event.title,
    url,
    startDate: structuredDate(event.start, event.timezone),
    endDate: structuredDate(event.end, event.timezone),
    eventStatus: structuredEventStatus(event.status),
    ...placeFields(event.place, url),
    ...withImage(origin, event.coverImageUrl),
    ...withDescription(event.description),
    organizer: organizer(origin, organisation),
    isAccessibleForFree: true,
    ...(event.registrationOpen === false
      ? {}
      : { offers: offer(event.registrationPath ? absoluteUrl(origin, event.registrationPath) : url, event.full === true) }),
    ...performers(origin, organisation.slug, event.slug, event.performers),
    ...(event.group
      ? { superEvent: { "@type": "Event", name: event.group.title, url: absoluteUrl(origin, publicPaths.group(organisation.slug, event.group.slug)) } }
      : {}),
  };
}

export type StructuredSession = {
  title: string;
  slug: string;
  descriptionText: string;
  /** Effective times, after any live delay. */
  start: Date | string;
  end: Date | string;
  performers?: readonly StructuredPerformer[];
};

/** A programme session page: an `Event` whose `superEvent` is the event. */
export function sessionJsonLd(origin: string, organisation: StructuredOrganisation, event: StructuredEvent, session: StructuredSession): JsonLd {
  const eventUrl = absoluteUrl(origin, publicPaths.event(organisation.slug, event.slug));
  const url = absoluteUrl(origin, publicPaths.session(organisation.slug, event.slug, session.slug));
  return {
    "@context": SCHEMA,
    "@type": "Event",
    name: session.title,
    url,
    startDate: structuredDate(session.start, event.timezone),
    endDate: structuredDate(session.end, event.timezone),
    eventStatus: structuredEventStatus(event.status),
    ...placeFields(event.place, eventUrl),
    ...withImage(origin, event.coverImageUrl),
    ...withDescription(session.descriptionText),
    organizer: organizer(origin, organisation),
    isAccessibleForFree: true,
    ...performers(origin, organisation.slug, event.slug, session.performers),
    superEvent: {
      "@type": "Event",
      name: event.title,
      url: eventUrl,
      startDate: structuredDate(event.start, event.timezone),
      endDate: structuredDate(event.end, event.timezone),
    },
  };
}

export type StructuredSeriesDate = {
  instanceId: string;
  seriesTitle: string;
  description: string;
  status: EventStatus;
  start: Date | string;
  end: Date | string;
  timezone: string;
  full: boolean;
  /** False for a past date, whose page shows no RSVP form: no offer is claimed then. Defaults to true. */
  registrationOpen?: boolean;
};

/**
 * One date of a recurring series: an `Event` whose `superEvent` is the
 * `EventSeries`. A series has no venue or online setting of its own, so no
 * location or attendance mode is claimed.
 */
export function seriesDateJsonLd(origin: string, organisation: StructuredOrganisation, date: StructuredSeriesDate): JsonLd {
  const url = absoluteUrl(origin, publicPaths.seriesDate(organisation.slug, date.instanceId));
  return {
    "@context": SCHEMA,
    "@type": "Event",
    name: date.seriesTitle,
    url,
    startDate: structuredDate(date.start, date.timezone),
    endDate: structuredDate(date.end, date.timezone),
    eventStatus: structuredEventStatus(date.status),
    ...withDescription(date.description),
    organizer: organizer(origin, organisation),
    isAccessibleForFree: true,
    ...(date.registrationOpen === false ? {} : { offers: offer(url, date.full) }),
    superEvent: { "@type": "EventSeries", name: date.seriesTitle, organizer: organizer(origin, organisation) },
  };
}

export type StructuredGroupEvent = {
  title: string;
  slug: string;
  start: Date | string;
  end: Date | string;
  timezone: string;
  isOnline: boolean;
  location: string;
};

export type StructuredGroup = {
  title: string;
  slug: string;
  description: string;
  start: Date | string;
  end: Date | string;
  timezone: string;
  location: string;
  mapLinkUrl?: string | null;
  coverImageUrl?: string | null;
  /** True when no event on the page can take another registration. */
  full: boolean;
  /** False when the page lists no event that takes registration: no offer is claimed then. Defaults to true. */
  registrationOpen?: boolean;
  /** Only the group's events that may themselves be indexed (published, released, listed). */
  subEvents: readonly StructuredGroupEvent[];
};

/**
 * An event group page: an `Event` with each indexable event as a `subEvent`.
 * The attendance mode is mixed only when the group has both online and
 * in-person parts; Yuyu has no hybrid event of its own.
 */
export function groupJsonLd(origin: string, organisation: StructuredOrganisation, group: StructuredGroup): JsonLd {
  const url = absoluteUrl(origin, publicPaths.group(organisation.slug, group.slug));
  const subEvents = group.subEvents.slice(0, STRUCTURED_SUB_EVENTS_MAX);
  const venue = group.location.trim();
  const hasOnline = subEvents.some((event) => event.isOnline);
  const hasInPerson = Boolean(venue) || subEvents.some((event) => !event.isOnline);
  const mode = hasOnline && hasInPerson ? ATTENDANCE.mixed : hasOnline ? ATTENDANCE.online : ATTENDANCE.offline;
  const map = safeHttpUrl(group.mapLinkUrl);
  const location = venue
    ? { "@type": "Place", name: venue, address: venue, ...(map ? { hasMap: map } : {}) }
    : hasOnline && !hasInPerson
      ? { "@type": "VirtualLocation", url }
      : null;
  return {
    "@context": SCHEMA,
    "@type": "Event",
    name: group.title,
    url,
    startDate: structuredDate(group.start, group.timezone),
    endDate: structuredDate(group.end, group.timezone),
    eventStatus: `${SCHEMA}/EventScheduled`,
    eventAttendanceMode: mode,
    ...(location ? { location } : {}),
    ...withImage(origin, group.coverImageUrl),
    ...withDescription(group.description),
    organizer: organizer(origin, organisation),
    isAccessibleForFree: true,
    ...(group.registrationOpen === false ? {} : { offers: offer(url, group.full) }),
    ...(subEvents.length > 0
      ? {
          subEvent: subEvents.map((event) => {
            const eventUrl = absoluteUrl(origin, publicPaths.event(organisation.slug, event.slug));
            return {
              "@type": "Event",
              name: event.title,
              url: eventUrl,
              startDate: structuredDate(event.start, event.timezone),
              endDate: structuredDate(event.end, event.timezone),
              ...placeFields({ isOnline: event.isOnline, location: event.location }, eventUrl),
            };
          }),
        }
      : {}),
  };
}

/** The organisation's public page: a schema.org `Organization`. */
export function organisationJsonLd(origin: string, organisation: StructuredOrganisation): JsonLd {
  const logo = absoluteImageUrl(origin, organisation.logoUrl);
  return {
    "@context": SCHEMA,
    "@type": "Organization",
    name: organisation.name,
    url: absoluteUrl(origin, publicPaths.organisation(organisation.slug)),
    ...(logo ? { logo } : {}),
    ...withDescription(organisation.description ?? ""),
  };
}

/**
 * Whether an event page (or one of its session pages) may carry structured
 * data: exactly when search engines may index it (`shouldIndexPublicEvent`:
 * published and listed) and its website is released. Hidden-link, unlisted
 * approval, invite-only, draft, offline and cancelled events emit nothing,
 * even to an organiser previewing them.
 */
export function eventPageEmitsStructuredData(input: { indexable: boolean; websiteReleased: boolean }): boolean {
  return input.indexable && input.websiteReleased;
}

/**
 * Whether the event page offers a way to register, so its structured data may
 * carry an offer. The same rule the page uses for its own form: published, not
 * ended, sign-ups not closed. A grouped event registers only through its group
 * page, so it counts only while that page is published and the event is not
 * walk-in only (shown there as "No registration needed").
 */
export function eventPageTakesRegistration(input: {
  published: boolean;
  ended: boolean;
  registrationClosed: boolean;
  grouped: boolean;
  groupPagePublished: boolean;
  walkInOnly: boolean;
}): boolean {
  // Walk-in only events, in a group or not, take nobody online (docs/FEATURES.md, "On-the-spot registration").
  if (!input.published || input.ended || input.registrationClosed || input.walkInOnly) return false;
  if (!input.grouped) return true;
  return input.groupPagePublished;
}

/** The event page's meta description is the event description cut to this length. */
export const EVENT_META_DESCRIPTION_MAX = 160;

/**
 * The text an event page's structured data may describe it with. While the
 * About section is shown: the text it shows (the rich About text, else the
 * event description). While it is off: only the meta description the page
 * already publishes (the event description's first 160 characters).
 */
export function eventPageDescriptionSource(input: { aboutSectionVisible: boolean; aboutText: string | null; description: string }): string {
  if (!input.aboutSectionVisible) return input.description.slice(0, EVENT_META_DESCRIPTION_MAX);
  return input.aboutText || input.description;
}
