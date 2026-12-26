import "server-only";

import { ContentVisibility, EventPrivacyType, EventStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { formatDate, formatDayLong } from "@/lib/format/datetime";
import { hasPlainUploadPath } from "@/lib/uploadUrl";
import { normalizeAccentHex } from "@/lib/theme/accent";
import { safeTimeZone } from "@/lib/timeZone";
import { shareKitBackground, type ShareCardKind, type ShareKitBackground, type ShareKitKind } from "@/lib/shareKits";

/*
 * What a share kit card shows, read from the database (docs/FEATURES.md,
 * "Share kits"). Every loader applies the same rule before it returns
 * anything: the event is published with its website released, it is not
 * invite-only, and its organiser has turned share kits on (off by default). Speakers
 * and sponsors must be published too. Anything else is null, and the routes
 * answer every null with the same 404, so a kit never reveals a draft
 * speaker, a hidden sponsor or an unpublished event.
 *
 * Only public page content is selected: no email address, answer, token or
 * other private field ever reaches a card.
 */

/** Events whose share kits may be served. */
export const shareableEventWhere = {
  status: EventStatus.PUBLISHED,
  privacyType: { not: EventPrivacyType.INVITE_ONLY },
  page: { is: { isPublished: true, shareKitsEnabled: true } },
} satisfies Prisma.EventWhereInput;

const eventSelect = {
  id: true,
  slug: true,
  title: true,
  startDateTime: true,
  endDateTime: true,
  timezone: true,
  coverImageUrl: true,
  organisationId: true,
  organisation: { select: { name: true, slug: true } },
  page: { select: { accentColor: true, shareKitBackground: true } },
} satisfies Prisma.EventSelect;

type SelectedEvent = Prisma.EventGetPayload<{ select: typeof eventSelect }>;

/** Everything one card is drawn from. Upload keys, never URLs or bytes. */
export type ShareCardSource = {
  kind: ShareCardKind;
  eventId: string;
  organisationId: string;
  orgSlug: string;
  eventSlug: string;
  organisationName: string;
  eventTitle: string;
  dateLine: string;
  accent: string;
  background: ShareKitBackground;
  /** The event cover's upload key, for the "cover" background. */
  coverKey: string | null;
  /** The speaker photo or sponsor logo upload key. */
  imageKey: string | null;
  /** Speaker or sponsor name, or the guest's name when they chose to show it. */
  personName: string | null;
  /** A speaker's first published session, or their headline. */
  personDetail: string | null;
  /** A speaker's first published session's title, for their post text (speaker portal emails). */
  sessionTitle?: string | null;
};

const ANY_ORIGIN = /^https?:\/\/[^/?#\\@]+(?=\/)/i;
const UPLOAD_PREFIX = "/api/uploads/";

/**
 * The storage key of an image stored on a record, only when it is this
 * organisation's own upload in the expected folder. A stored URL that points
 * anywhere else (another organisation's upload, an outside address) is
 * ignored, so a card only ever embeds the organisation's own images.
 */
export function ownUploadKey(value: string | null | undefined, organisationId: string, category: string): string | null {
  if (!value || !hasPlainUploadPath(value)) return null;
  const path = value.startsWith("/") ? value : value.replace(ANY_ORIGIN, "");
  if (!path.startsWith(UPLOAD_PREFIX)) return null;
  const key = path.slice(UPLOAD_PREFIX.length);
  return key.startsWith(`organisations/${organisationId}/${category}/`) ? key : null;
}

/** "Saturday, 14 March 2030", or "14 Mar 2030 – 16 Mar 2030" for an event over several days, in the event's time zone. */
export function shareDateLine(start: Date, end: Date, timeZone: string): string {
  const zone = safeTimeZone(timeZone);
  const startDay = formatDate(start, zone);
  const endDay = formatDate(end, zone);
  // A reference in another year makes formatDayLong always add the year.
  if (startDay === endDay || end <= start) return formatDayLong(start, zone, new Date(Date.UTC(1970, 0, 1)));
  return `${startDay} – ${endDay}`;
}

function eventParts(event: SelectedEvent) {
  return {
    eventId: event.id,
    organisationId: event.organisationId,
    orgSlug: event.organisation.slug,
    eventSlug: event.slug,
    organisationName: event.organisation.name,
    eventTitle: event.title,
    dateLine: shareDateLine(event.startDateTime, event.endDateTime, event.timezone),
    accent: normalizeAccentHex(event.page?.accentColor),
    background: shareKitBackground(event.page?.shareKitBackground),
    coverKey: ownUploadKey(event.coverImageUrl, event.organisationId, "event-covers"),
  };
}

/** A published speaker's card, or null. */
export async function loadSpeakerShareCard(id: string): Promise<ShareCardSource | null> {
  const speaker = await prisma.eventSpeaker.findFirst({
    where: { id, visibility: ContentVisibility.PUBLISHED, event: shareableEventWhere },
    select: {
      id: true,
      name: true,
      headline: true,
      photoUrl: true,
      event: { select: eventSelect },
      sessions: {
        where: { session: { visibility: ContentVisibility.PUBLISHED } },
        select: { session: { select: { title: true, startDateTime: true, sortOrder: true } } },
      },
    },
  });
  if (!speaker) return null;
  const first = speaker.sessions
    .map((row) => row.session)
    .sort((a, b) => a.startDateTime.getTime() - b.startDateTime.getTime() || a.sortOrder - b.sortOrder)[0];
  return {
    kind: "speaker",
    ...eventParts(speaker.event),
    imageKey: ownUploadKey(speaker.photoUrl, speaker.event.organisationId, "event-speakers"),
    personName: speaker.name,
    personDetail: first?.title ?? (speaker.headline || null),
    sessionTitle: first?.title ?? null,
  };
}

/** A published sponsor's card, or null. */
export async function loadSponsorShareCard(id: string): Promise<ShareCardSource | null> {
  const sponsor = await prisma.eventSponsor.findFirst({
    where: { id, visibility: ContentVisibility.PUBLISHED, event: shareableEventWhere },
    select: { id: true, name: true, logoUrl: true, event: { select: eventSelect } },
  });
  if (!sponsor) return null;
  return {
    kind: "sponsor",
    ...eventParts(sponsor.event),
    imageKey: ownUploadKey(sponsor.logoUrl, sponsor.event.organisationId, "event-sponsors"),
    personName: sponsor.name,
    personDetail: null,
  };
}

export async function loadShareKitCard(kind: ShareKitKind, id: string): Promise<ShareCardSource | null> {
  return kind === "speaker" ? loadSpeakerShareCard(id) : loadSponsorShareCard(id);
}

/**
 * A guest's "I'm going" card, from their ticket. Only a confirmed
 * registration for a single event whose kits may be served. The card never
 * shows the QR code or anything from the ticket except the guest's name, and
 * that only when they asked for it (`withName`).
 */
export async function loadAttendeeShareCard(checkInToken: string, withName: boolean): Promise<ShareCardSource | null> {
  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken },
    select: {
      status: true,
      guestName: true,
      user: { select: { name: true } },
      event: { select: { ...eventSelect, status: true, privacyType: true, page: { select: { accentColor: true, shareKitBackground: true, isPublished: true, shareKitsEnabled: true } } } },
    },
  });
  const event = rsvp?.event;
  if (!rsvp || rsvp.status !== "CONFIRMED" || !event) return null;
  if (event.status !== EventStatus.PUBLISHED || event.privacyType === EventPrivacyType.INVITE_ONLY || !event.page?.isPublished || !event.page.shareKitsEnabled) return null;
  const name = withName ? rsvp.user?.name?.trim() || rsvp.guestName?.trim() || null : null;
  return { kind: "attendee", ...eventParts(event), imageKey: null, personName: name, personDetail: null };
}

/** Whether an event's kits may be served now (the dashboard explains why not). */
export function shareKitAvailability(event: {
  status: EventStatus;
  privacyType: EventPrivacyType;
  page: { isPublished: boolean; shareKitsEnabled: boolean } | null;
}): { available: true } | { available: false; reason: string } {
  if (!event.page?.shareKitsEnabled) return { available: false, reason: "Share kits are turned off for this event." };
  if (event.status !== EventStatus.PUBLISHED || !event.page?.isPublished) return { available: false, reason: "Share kits work once the event is published." };
  if (event.privacyType === EventPrivacyType.INVITE_ONLY) return { available: false, reason: "Invite-only events have no share kits: their page is not public." };
  return { available: true };
}
