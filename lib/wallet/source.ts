import "server-only";

import { EventStatus, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isPassTokenShape } from "@/lib/passPaths";
import { safeTimeZone } from "@/lib/timeZone";
import { normalizeAccentHex, INK_ACCENT } from "@/lib/theme/accent";
import { formatDayShort, formatTime } from "@/lib/format/datetime";
import { cleanCoordinates, type WalletPassContent } from "@/lib/wallet/content";
import { storageKeyFromUploadUrl } from "@/lib/wallet/images";

/*
 * Which tickets get a wallet pass, and what it shows (docs/WALLET_PASSES.md).
 * Only organisations that turned wallet passes on (walletPassesEnabled,
 * docs/DECISIONS.md), and only confirmed places: a waitlisted, pending,
 * declined or cancelled
 * registration, a cancelled event, and a ticket already used at the door
 * (unless the event checks guests in each day) get nothing. The ticket token
 * or pass view token is the only credential, exactly as for the ticket page.
 */

/** Same shape check as the ticket page and its download. */
export function isTicketTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value);
}

function publicPageUrl(path: string): string | null {
  const base = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") ?? "";
  return /^https?:\/\//i.test(base) ? `${base}${path}` : null;
}

function holderName(rsvp: { user: { name: string | null } | null; guestName: string | null; guestEmail: string | null }): string {
  return rsvp.user?.name?.trim() || rsvp.guestName?.trim() || rsvp.guestEmail?.split("@")[0] || "Guest";
}

/** Whether a ticket can have a wallet pass now. Shared by the ticket page and the routes. */
export function ticketWalletEligible(rsvp: {
  status: RsvpStatus;
  checkedInAt: Date | null;
  passId: string | null;
  event: { status: EventStatus; dailyCheckIn: boolean; organisation: { walletPassesEnabled: boolean } } | null;
  eventInstance: { series: { status: EventStatus; organisation: { walletPassesEnabled: boolean } } } | null;
}): boolean {
  if (rsvp.status !== RsvpStatus.CONFIRMED || rsvp.passId) return false;
  const organisation = rsvp.event?.organisation ?? rsvp.eventInstance?.series.organisation;
  if (organisation?.walletPassesEnabled !== true) return false;
  const status = rsvp.event?.status ?? rsvp.eventInstance?.series.status;
  if (!status || status === EventStatus.CANCELLED) return false;
  // A used ticket shows no QR any more, unless guests check in each day.
  return !rsvp.checkedInAt || rsvp.event?.dailyCheckIn === true;
}

/** The pass for a ticket token, or null when there is none to give. */
export async function ticketWalletContent(token: unknown): Promise<WalletPassContent | null> {
  if (!isTicketTokenShape(token)) return null;
  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken: token },
    select: {
      id: true,
      status: true,
      checkedInAt: true,
      checkInToken: true,
      passId: true,
      isCrew: true,
      guestName: true,
      guestEmail: true,
      user: { select: { name: true } },
      event: {
        select: {
          id: true,
          title: true,
          slug: true,
          status: true,
          dailyCheckIn: true,
          startDateTime: true,
          endDateTime: true,
          timezone: true,
          location: true,
          isOnline: true,
          latitude: true,
          longitude: true,
          coverImageUrl: true,
          page: { select: { accentColor: true, isPublished: true } },
          organisation: { select: { name: true, slug: true, logoUrl: true, walletPassesEnabled: true } },
        },
      },
      eventInstance: {
        select: {
          startDateTime: true,
          endDateTime: true,
          series: { select: { id: true, title: true, status: true, timezone: true, organisation: { select: { name: true, logoUrl: true, walletPassesEnabled: true } } } },
        },
      },
    },
  });
  if (!rsvp || !ticketWalletEligible(rsvp)) return null;
  const event = rsvp.event;
  if (event) {
    return {
      kind: "ticket",
      sourceId: rsvp.id,
      classKey: `e-${event.id}`,
      qrValue: rsvp.checkInToken,
      title: event.title,
      organisationName: event.organisation.name,
      holderName: holderName(rsvp),
      startsAt: event.startDateTime,
      endsAt: event.endDateTime,
      timeZone: safeTimeZone(event.timezone),
      location: event.location || null,
      isOnline: event.isOnline,
      accentColor: normalizeAccentHex(event.page?.accentColor),
      coverKey: storageKeyFromUploadUrl(event.coverImageUrl),
      logoKey: storageKeyFromUploadUrl(event.organisation.logoUrl),
      coordinates: event.isOnline ? [] : cleanCoordinates([event]),
      pageUrl: event.status === EventStatus.PUBLISHED && event.page?.isPublished
        ? publicPageUrl(`/${encodeURIComponent(event.organisation.slug)}/${encodeURIComponent(event.slug)}`)
        : null,
      crew: rsvp.isCrew,
      events: [],
    };
  }
  const instance = rsvp.eventInstance;
  if (!instance) return null;
  return {
    kind: "ticket",
    sourceId: rsvp.id,
    classKey: `s-${instance.series.id}`,
    qrValue: rsvp.checkInToken,
    title: instance.series.title,
    organisationName: instance.series.organisation.name,
    holderName: holderName(rsvp),
    startsAt: instance.startDateTime,
    endsAt: instance.endDateTime,
    timeZone: safeTimeZone(instance.series.timezone),
    location: null,
    isOnline: false,
    accentColor: INK_ACCENT,
    coverKey: null,
    logoKey: storageKeyFromUploadUrl(instance.series.organisation.logoUrl),
    coordinates: [],
    pageUrl: null,
    crew: rsvp.isCrew,
    events: [],
  };
}

/**
 * The pass for an event-group pass view token. It needs at least one
 * confirmed place at an event that isn't cancelled; the QR is the pass's scan
 * code, which works at each of its events (docs/EVENT_GROUPS.md).
 */
export async function groupPassWalletContent(viewToken: unknown): Promise<WalletPassContent | null> {
  if (!isPassTokenShape(viewToken)) return null;
  const pass = await prisma.pass.findUnique({
    where: { viewToken },
    select: {
      id: true,
      name: true,
      scanCode: true,
      eventGroup: {
        select: {
          id: true,
          title: true,
          slug: true,
          isPublished: true,
          timezone: true,
          location: true,
          accentColor: true,
          coverImageUrl: true,
          organisation: { select: { name: true, slug: true, logoUrl: true, walletPassesEnabled: true } },
        },
      },
      rsvps: {
        where: { eventId: { not: null }, status: RsvpStatus.CONFIRMED },
        select: {
          event: {
            select: {
              title: true,
              status: true,
              groupRole: true,
              startDateTime: true,
              endDateTime: true,
              timezone: true,
              isOnline: true,
              latitude: true,
              longitude: true,
            },
          },
        },
      },
    },
  });
  if (!pass || !pass.eventGroup.organisation.walletPassesEnabled) return null;
  const events = pass.rsvps
    .map((row) => row.event)
    .filter((event): event is NonNullable<typeof event> => Boolean(event && event.status !== EventStatus.CANCELLED))
    .sort((a, b) => (a.groupRole === b.groupRole ? a.startDateTime.getTime() - b.startDateTime.getTime() : a.groupRole === "MAIN_ENTRY" ? -1 : 1));
  if (events.length === 0) return null;
  const group = pass.eventGroup;
  const startsAt = new Date(Math.min(...events.map((event) => event.startDateTime.getTime())));
  const endsAt = new Date(Math.max(...events.map((event) => event.endDateTime.getTime())));
  return {
    kind: "groupPass",
    sourceId: pass.id,
    classKey: `g-${group.id}`,
    qrValue: pass.scanCode,
    title: group.title,
    organisationName: group.organisation.name,
    holderName: pass.name.trim() || "Guest",
    startsAt,
    endsAt,
    timeZone: safeTimeZone(group.timezone),
    location: group.location || null,
    isOnline: false,
    accentColor: normalizeAccentHex(group.accentColor),
    coverKey: storageKeyFromUploadUrl(group.coverImageUrl),
    logoKey: storageKeyFromUploadUrl(group.organisation.logoUrl),
    coordinates: cleanCoordinates(events.filter((event) => !event.isOnline)),
    pageUrl: group.isPublished ? publicPageUrl(`/${encodeURIComponent(group.organisation.slug)}/g/${encodeURIComponent(group.slug)}`) : null,
    crew: false,
    events: events.map((event) => {
      const zone = safeTimeZone(event.timezone);
      return { title: event.title, when: `${formatDayShort(event.startDateTime, zone, startsAt)}, ${formatTime(event.startDateTime, zone)}` };
    }),
  };
}
