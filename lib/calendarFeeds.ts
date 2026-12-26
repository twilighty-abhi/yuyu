import "server-only";

import { ContentVisibility, EventPrivacyType, EventStatus, RsvpStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { calendarUid, type CalendarDocument, type CalendarEntry } from "@/lib/calendarInvite";
import { publicEventLocation } from "@/lib/calendarLinks";
import { hashPersonalFeedToken } from "@/lib/calendarFeedToken";
import { isPersonalFeedTokenShape } from "@/lib/calendarPaths";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { listedEventAudienceWhere } from "@/lib/eventVisibility";
import { resolvePublicEventAccess } from "@/lib/publicEventAccess";

/*
 * What each calendar feed and .ics download lists (docs/FEATURES.md,
 * "Calendar feeds"; docs/SECURITY.md). Every loader returns null for
 * anything a visitor may not see, and the route answers every null with the
 * same empty 404, so a feed never tells an unknown organisation from a hidden
 * event.
 *
 * - Organisation feed: exactly the organisation page's public listing
 *   (published, released, listed events; published public series dates),
 *   one month back to twelve months ahead.
 * - Programme feed: the published sessions of an event an anonymous visitor
 *   can open (published, released, not invite-only), at their live times.
 * - Personal feed: the token owner's own confirmed registrations, linking to
 *   event pages and never to tickets, and the published sessions they
 *   starred for those registrations (personal agenda) at their live times,
 *   linking to the session pages.
 *
 * No entry ever carries a ticket, check-in, certificate or other bearer link,
 * an attendee's name or email, or an answer.
 */

/** Organisation feed window: one month back, twelve months ahead. */
export const ORGANISATION_FEED_MONTHS_BACK = 1;
export const ORGANISATION_FEED_MONTHS_AHEAD = 12;
/** The most events, and separately series dates, one organisation feed lists. */
export const ORGANISATION_FEED_LIMIT = 500;
/** The most sessions a programme feed lists. */
export const PROGRAMME_FEED_LIMIT = 1000;
/** Personal feed: registrations that ended up to a month ago, and later ones; at most this many. */
export const PERSONAL_FEED_MONTHS_BACK = 1;
export const PERSONAL_FEED_LIMIT = 500;
/** Personal feed: at most this many starred sessions (personal agenda), newest stars kept past the cap. */
export const PERSONAL_FEED_SESSION_LIMIT = 500;
/** Suggested refresh for subscribers, in minutes. */
export const FEED_REFRESH_MINUTES = 360;
/** How often a personal feed fetch may update `lastUsedAt`. */
export const FEED_LAST_USED_INTERVAL_MS = 60 * 60_000;

const DESCRIPTION_LIMIT = 500;

export type LoadedCalendar = {
  document: CalendarDocument;
  filename: string;
  /** Whether the content is public (cacheable by shared caches) or for one viewer only. */
  audience: "public" | "private";
};

function shiftMonths(date: Date, months: number) {
  const shifted = new Date(date.getTime());
  shifted.setUTCMonth(shifted.getUTCMonth() + months);
  return shifted;
}

function absolute(origin: string, path: string) {
  return `${origin.replace(/\/$/, "")}${path}`;
}

function excerpt(text: string) {
  const plain = text.replace(/\s+/g, " ").trim();
  return plain.length > DESCRIPTION_LIMIT ? `${plain.slice(0, DESCRIPTION_LIMIT - 1).trimEnd()}…` : plain;
}

function joinDescription(...parts: Array<string | null | undefined>) {
  return parts.map((part) => part?.trim()).filter(Boolean).join("\n\n");
}

/** A filename-safe stem: lower-case letters, digits and dashes. */
export function calendarFilename(stem: string) {
  return `${stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "calendar"}.ics`;
}

const publicEventFields = {
  id: true,
  title: true,
  slug: true,
  description: true,
  startDateTime: true,
  endDateTime: true,
  location: true,
  isOnline: true,
  status: true,
  calendarSequence: true,
  createdAt: true,
} satisfies Prisma.EventSelect;

type PublicEventRow = Prisma.EventGetPayload<{ select: typeof publicEventFields }>;

export function publicEventEntry(event: PublicEventRow, orgSlug: string, origin: string): CalendarEntry {
  const url = absolute(origin, `/${orgSlug}/${event.slug}`);
  return {
    uid: calendarUid("event", event.id),
    sequence: event.calendarSequence,
    title: event.title,
    start: event.startDateTime,
    end: event.endDateTime,
    location: publicEventLocation(event),
    description: joinDescription(excerpt(event.description), url),
    url,
    status: event.status === EventStatus.CANCELLED ? "CANCELLED" : "CONFIRMED",
    stamp: event.createdAt,
  };
}

type InstanceRow = { id: string; startDateTime: Date; endDateTime: Date; createdAt: Date; series: { title: string; description: string; status: EventStatus } };

export function instanceEntry(instance: InstanceRow, orgSlug: string, origin: string): CalendarEntry {
  const url = absolute(origin, `/${orgSlug}/i/${instance.id}`);
  return {
    uid: calendarUid("instance", instance.id),
    title: instance.series.title,
    start: instance.startDateTime,
    end: instance.endDateTime,
    description: joinDescription(excerpt(instance.series.description), url),
    url,
    status: instance.series.status === EventStatus.CANCELLED ? "CANCELLED" : "CONFIRMED",
    stamp: instance.createdAt,
  };
}

/** The organisation page's public listing as a feed, or null for an unknown organisation. */
export async function loadOrganisationFeed(orgSlug: string, origin: string, now: Date = new Date()): Promise<LoadedCalendar | null> {
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true, name: true, slug: true } });
  if (!org) return null;
  const windowStart = shiftMonths(now, -ORGANISATION_FEED_MONTHS_BACK);
  const windowEnd = shiftMonths(now, ORGANISATION_FEED_MONTHS_AHEAD);
  // The same boundary as app/[orgSlug]/page.tsx: hidden-link, unlisted
  // approval, invite-only, draft, offline and cancelled events stay out.
  const [events, instances] = await Promise.all([
    prisma.event.findMany({
      where: {
        organisationId: org.id,
        status: EventStatus.PUBLISHED,
        AND: listedEventAudienceWhere,
        page: { is: { isPublished: true } },
        endDateTime: { gte: windowStart },
        startDateTime: { lte: windowEnd },
      },
      select: publicEventFields,
      orderBy: [{ startDateTime: "asc" }, { id: "asc" }],
      take: ORGANISATION_FEED_LIMIT,
    }),
    prisma.eventInstance.findMany({
      where: {
        series: { organisationId: org.id, status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC },
        endDateTime: { gte: windowStart },
        startDateTime: { lte: windowEnd },
      },
      select: { id: true, startDateTime: true, endDateTime: true, createdAt: true, series: { select: { title: true, description: true, status: true } } },
      orderBy: [{ startDateTime: "asc" }, { id: "asc" }],
      take: ORGANISATION_FEED_LIMIT,
    }),
  ]);
  const entries = [...events.map((event) => publicEventEntry(event, org.slug, origin)), ...instances.map((instance) => instanceEntry(instance, org.slug, origin))].sort(
    (a, b) => a.start.getTime() - b.start.getTime() || a.uid.localeCompare(b.uid),
  );
  return { document: { name: org.name, refreshMinutes: FEED_REFRESH_MINUTES, entries }, filename: calendarFilename(org.slug), audience: "public" };
}

/**
 * An event an anonymous visitor can open: published with its website
 * released, and not invite-only. Hidden-link events count, like their pages:
 * the feed's own address already holds the event's slug.
 */
async function anonymousEvent<T extends Prisma.EventSelect>(orgSlug: string, eventSlug: string, select: T) {
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true, slug: true, name: true } });
  if (!org) return null;
  const event = await prisma.event.findFirst({
    where: {
      organisationId: org.id,
      slug: eventSlug,
      status: EventStatus.PUBLISHED,
      page: { is: { isPublished: true } },
      privacyType: { not: EventPrivacyType.INVITE_ONLY },
    },
    select,
  });
  return event ? { org, event } : null;
}

/** The event's published sessions at their live times, or null when the programme page would 404 for a visitor. */
export async function loadProgrammeFeed(orgSlug: string, eventSlug: string, origin: string): Promise<LoadedCalendar | null> {
  const found = await anonymousEvent(orgSlug, eventSlug, {
    id: true,
    title: true,
    slug: true,
    location: true,
    isOnline: true,
    sessions: {
      where: { visibility: ContentVisibility.PUBLISHED },
      select: {
        id: true,
        slug: true,
        title: true,
        type: true,
        startDateTime: true,
        endDateTime: true,
        sortOrder: true,
        delayMinutes: true,
        trackId: true,
        createdAt: true,
        track: { select: { name: true } },
        speakers: {
          where: { speaker: { visibility: ContentVisibility.PUBLISHED } },
          select: { speaker: { select: { name: true } } },
          orderBy: { sortOrder: "asc" },
        },
      },
      orderBy: [{ startDateTime: "asc" }, { sortOrder: "asc" }],
      take: PROGRAMME_FEED_LIMIT,
    },
  });
  if (!found) return null;
  const { org, event } = found;
  const location = publicEventLocation(event);
  const entries = effectiveEventProgram(event.sessions).map((session): CalendarEntry => {
    const url = absolute(origin, `/${org.slug}/${event.slug}/sessions/${session.slug}`);
    const speakers = session.speakers.map((item) => item.speaker.name).join(", ");
    return {
      uid: calendarUid("session", session.id),
      title: session.title,
      start: session.effectiveStartDateTime,
      end: session.effectiveEndDateTime,
      location,
      description: joinDescription(
        [session.type, session.track.name].filter(Boolean).join(" · "),
        speakers ? `With ${speakers}` : null,
        `Part of ${event.title}`,
        url,
      ),
      url,
      stamp: session.createdAt,
    };
  });
  return { document: { name: `${event.title} programme`, refreshMinutes: FEED_REFRESH_MINUTES, entries }, filename: calendarFilename(`${event.slug}-programme`), audience: "public" };
}

/**
 * One event as an .ics download, with the event page's own access rule
 * (resolvePublicEventAccess: an invited, signed-in guest gets an invite-only
 * event, an organiser a draft preview). Those two answers are private.
 */
export async function loadEventCalendar(orgSlug: string, eventSlug: string, origin: string): Promise<LoadedCalendar | null> {
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true, slug: true } });
  if (!org) return null;
  const event = await prisma.event.findUnique({
    where: { organisationId_slug: { organisationId: org.id, slug: eventSlug } },
    select: { ...publicEventFields, privacyType: true, page: { select: { isPublished: true } } },
  });
  if (!event) return null;
  const access = await resolvePublicEventAccess({
    organisationId: org.id,
    eventId: event.id,
    status: event.status,
    privacyType: event.privacyType,
    websiteReleased: event.page?.isPublished ?? false,
  });
  if (!access.allowed) return null;
  const audience = access.preview || event.privacyType === EventPrivacyType.INVITE_ONLY ? "private" : "public";
  return { document: { entries: [publicEventEntry(event, org.slug, origin)] }, filename: calendarFilename(event.slug), audience };
}

/** One series date as an .ics download, with the occurrence page's access rule. */
export async function loadInstanceCalendar(orgSlug: string, instanceId: string, origin: string): Promise<LoadedCalendar | null> {
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true, slug: true } });
  if (!org) return null;
  const instance = await prisma.eventInstance.findFirst({
    where: { id: instanceId, series: { organisationId: org.id } },
    select: { id: true, startDateTime: true, endDateTime: true, createdAt: true, series: { select: { id: true, slug: true, title: true, description: true, status: true, privacyType: true } } },
  });
  if (!instance) return null;
  const access = await resolvePublicEventAccess({ organisationId: org.id, eventSeriesId: instance.series.id, status: instance.series.status, privacyType: instance.series.privacyType });
  if (!access.allowed) return null;
  const audience = access.preview || instance.series.privacyType === EventPrivacyType.INVITE_ONLY ? "private" : "public";
  return { document: { entries: [instanceEntry(instance, org.slug, origin)] }, filename: calendarFilename(instance.series.slug), audience };
}

/* ---------- Registrations (ticket download and personal feed) ---------- */

const registrationSelect = {
  id: true,
  isCrew: true,
  event: {
    select: {
      ...publicEventFields,
      page: { select: { isPublished: true } },
      organisation: { select: { slug: true, name: true } },
    },
  },
  eventInstance: {
    select: {
      id: true,
      startDateTime: true,
      endDateTime: true,
      createdAt: true,
      series: { select: { title: true, description: true, status: true, organisation: { select: { slug: true, name: true } } } },
    },
  },
} satisfies Prisma.RSVPSelect;

type RegistrationRow = Prisma.RSVPGetPayload<{ select: typeof registrationSelect }>;

/**
 * A guest's own entry for a registration. The guest sees the event's stored
 * location (as on their ticket and in their confirmation email), and a link
 * to the event page only while that page is live. Never the ticket link.
 */
export function registrationEntry(rsvp: RegistrationRow, origin: string): CalendarEntry | null {
  const note = rsvp.isCrew ? "You're on the crew for this event." : "You're registered for this event.";
  if (rsvp.event) {
    const event = rsvp.event;
    const live = event.status === EventStatus.PUBLISHED && event.page?.isPublished === true;
    const url = live ? absolute(origin, `/${event.organisation.slug}/${event.slug}`) : null;
    const cancelled = event.status === EventStatus.CANCELLED;
    return {
      uid: calendarUid("event", event.id),
      sequence: event.calendarSequence,
      title: event.title,
      start: event.startDateTime,
      end: event.endDateTime,
      location: event.isOnline ? event.location.trim() || "Online" : event.location.trim() || null,
      description: joinDescription(cancelled ? "This event has been cancelled." : note, `Organised by ${event.organisation.name}`, url),
      url,
      status: cancelled ? "CANCELLED" : "CONFIRMED",
      stamp: event.createdAt,
    };
  }
  if (rsvp.eventInstance) {
    const instance = rsvp.eventInstance;
    const series = instance.series;
    const live = series.status === EventStatus.PUBLISHED;
    const url = live ? absolute(origin, `/${series.organisation.slug}/i/${instance.id}`) : null;
    const cancelled = series.status === EventStatus.CANCELLED;
    return {
      uid: calendarUid("instance", instance.id),
      title: series.title,
      start: instance.startDateTime,
      end: instance.endDateTime,
      description: joinDescription(cancelled ? "This event has been cancelled." : note, `Organised by ${series.organisation.name}`, url),
      url,
      status: cancelled ? "CANCELLED" : "CONFIRMED",
      stamp: instance.createdAt,
    };
  }
  return null;
}

/** The ticket's own .ics download: its event or series date, for a confirmed registration only. */
export async function loadTicketCalendar(ticketToken: string, origin: string): Promise<LoadedCalendar | null> {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(ticketToken)) return null;
  const rsvp = await prisma.rSVP.findUnique({ where: { checkInToken: ticketToken }, select: { ...registrationSelect, status: true } });
  if (!rsvp || rsvp.status !== RsvpStatus.CONFIRMED) return null;
  const entry = registrationEntry(rsvp, origin);
  if (!entry) return null;
  return { document: { entries: [entry] }, filename: calendarFilename(entry.title), audience: "private" };
}

/** Events a personal feed lists: live ones, and cancelled ones so calendars show them as cancelled. Drafts and offline events drop out. */
const personalEventWhere = {
  OR: [{ status: EventStatus.PUBLISHED, page: { is: { isPublished: true } } }, { status: EventStatus.CANCELLED }],
} satisfies Prisma.EventWhereInput;

/**
 * The feed owner's starred sessions (docs/FEATURES.md, "Personal agenda"):
 * published sessions of live events with personal agendas turned on that the owner is confirmed for, from their
 * own registrations (`RSVP.userId`), at their live times. Live times come
 * from each event's whole published programme, as on the programme page.
 */
async function loadStarredSessionEntries(userId: string, since: Date, origin: string): Promise<CalendarEntry[]> {
  const items = await prisma.agendaItem.findMany({
    where: {
      rsvp: { is: { userId, status: RsvpStatus.CONFIRMED } },
      session: {
        is: {
          visibility: ContentVisibility.PUBLISHED,
          // Live events with personal agendas turned on (lib/core/agenda.ts `agendaOpenEventWhere`).
          event: { is: { status: EventStatus.PUBLISHED, page: { is: { isPublished: true, agendaEnabled: true } }, endDateTime: { gte: since } } },
        },
      },
    },
    select: { sessionId: true, session: { select: { eventId: true } } },
    orderBy: [{ createdAt: "desc" }, { sessionId: "asc" }],
    take: PERSONAL_FEED_SESSION_LIMIT,
  });
  if (items.length === 0) return [];
  const starred = new Set(items.map((item) => item.sessionId));
  const eventIds = [...new Set(items.map((item) => item.session.eventId))];
  const events = await prisma.event.findMany({
    where: { id: { in: eventIds } },
    select: {
      id: true,
      title: true,
      slug: true,
      location: true,
      isOnline: true,
      organisation: { select: { slug: true } },
      sessions: {
        where: { visibility: ContentVisibility.PUBLISHED },
        select: { id: true, slug: true, title: true, type: true, trackId: true, startDateTime: true, endDateTime: true, sortOrder: true, delayMinutes: true, createdAt: true, track: { select: { name: true } } },
        orderBy: [{ startDateTime: "asc" }, { sortOrder: "asc" }],
        take: PROGRAMME_FEED_LIMIT,
      },
    },
  });
  return events.flatMap((event) => {
    // The guest's own feed shows the stored location, as their registration entry does.
    const location = event.isOnline ? event.location.trim() || "Online" : event.location.trim() || null;
    return effectiveEventProgram(event.sessions)
      .filter((session) => starred.has(session.id))
      .map((session): CalendarEntry => {
        const url = absolute(origin, `/${event.organisation.slug}/${event.slug}/sessions/${session.slug}`);
        return {
          uid: calendarUid("session", session.id),
          title: session.title,
          start: session.effectiveStartDateTime,
          end: session.effectiveEndDateTime,
          location,
          description: joinDescription(
            [session.type, session.track.name].filter(Boolean).join(" · "),
            `In your agenda for ${event.title}`,
            url,
          ),
          url,
          stamp: session.createdAt,
        };
      });
  });
}

/**
 * The personal feed for a token, or null for a malformed, unknown, replaced
 * or turned-off link. Keyed on the token's digest only; the registrations are
 * the owner's own (`RSVP.userId`), never matched by email.
 */
export async function loadPersonalFeed(token: string, origin: string, now: Date = new Date()): Promise<LoadedCalendar | null> {
  if (!isPersonalFeedTokenShape(token)) return null;
  const feed = await prisma.personalCalendarFeed.findUnique({
    where: { tokenHash: hashPersonalFeedToken(token) },
    select: { id: true, userId: true, lastUsedAt: true },
  });
  if (!feed) return null;
  const since = shiftMonths(now, -PERSONAL_FEED_MONTHS_BACK);
  const rsvps = await prisma.rSVP.findMany({
    where: {
      userId: feed.userId,
      status: RsvpStatus.CONFIRMED,
      OR: [
        { event: { is: { ...personalEventWhere, endDateTime: { gte: since } } } },
        { eventInstance: { is: { endDateTime: { gte: since }, series: { status: { in: [EventStatus.PUBLISHED, EventStatus.CANCELLED] } } } } },
      ],
    },
    select: registrationSelect,
    // Past the cap, keep the newest registrations (usually the upcoming events); entries are sorted by start below.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: PERSONAL_FEED_LIMIT,
  });
  const sessionEntries = await loadStarredSessionEntries(feed.userId, since, origin);
  const entries = [...rsvps.flatMap((rsvp) => registrationEntry(rsvp, origin) ?? []), ...sessionEntries]
    .sort((a, b) => a.start.getTime() - b.start.getTime() || a.uid.localeCompare(b.uid));
  if (!feed.lastUsedAt || now.getTime() - feed.lastUsedAt.getTime() >= FEED_LAST_USED_INTERVAL_MS) {
    // At most one write an hour per feed; a lost race or a failure never fails the fetch.
    await prisma.personalCalendarFeed
      .updateMany({ where: { id: feed.id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(now.getTime() - FEED_LAST_USED_INTERVAL_MS) } }] }, data: { lastUsedAt: now } })
      .catch(() => undefined);
  }
  return { document: { name: "My events", refreshMinutes: FEED_REFRESH_MINUTES, entries }, filename: "my-events.ics", audience: "private" };
}
