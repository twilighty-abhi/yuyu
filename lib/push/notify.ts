import "server-only";

import crypto from "crypto";
import { ContentVisibility, EventStatus, Prisma, RsvpStatus } from "@prisma/client";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { formatDayShort, formatTime } from "@/lib/format/datetime";
import { safeTimeZone } from "@/lib/timeZone";
import { queuePush, type PushClient } from "@/lib/push/queue";

/*
 * The notifications Yuyu queues by itself (roadmap 5.4, "What is pushed";
 * docs/PUSH_NOTIFICATIONS.md). Each is called inside the transaction of the
 * change it describes. Push is something the recipient turned on, per
 * device and category, so these are not the "automatic bulk sends" roadmap
 * rule 6 forbids for email: nobody gets a push they did not ask for, and
 * each one answers a change to their own registration or agenda. Links are
 * public event pages, session pages or the account's own pages, never a
 * ticket link.
 */

export function eventPagePath(organisationSlug: string, eventSlug: string): string {
  return `/${encodeURIComponent(organisationSlug)}/${encodeURIComponent(eventSlug)}`;
}

function shortHash(...parts: string[]): string {
  return crypto.createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/** Registrations that still hold or wait for a place (not declined). */
const WAITING_OR_IN: RsvpStatus[] = [RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED, RsvpStatus.PENDING_APPROVAL];

/**
 * "You're in": a registration was approved or came off the waitlist. Called
 * from the registration status email (lib/outbox.ts,
 * `enqueueRsvpStatusNotification`), so it fires wherever that email does.
 * An account's devices open Account → Registrations; a guest's ticket-page
 * device opens the event page.
 */
export async function queueRegistrationApprovedPush(client: PushClient, checkInToken: string, now = new Date()): Promise<number> {
  const rsvp = await client.rSVP.findUnique({
    where: { checkInToken },
    select: {
      id: true,
      userId: true,
      status: true,
      event: { select: { title: true, slug: true, organisationId: true, organisation: { select: { slug: true } } } },
      eventInstance: { select: { id: true, series: { select: { title: true, organisationId: true, organisation: { select: { slug: true } } } } } },
    },
  });
  if (!rsvp || rsvp.status !== RsvpStatus.CONFIRMED) return 0;
  const target = rsvp.event
    ? { title: rsvp.event.title, organisationId: rsvp.event.organisationId, path: eventPagePath(rsvp.event.organisation.slug, rsvp.event.slug) }
    : rsvp.eventInstance
      ? { title: rsvp.eventInstance.series.title, organisationId: rsvp.eventInstance.series.organisationId, path: `/${encodeURIComponent(rsvp.eventInstance.series.organisation.slug)}/i/${encodeURIComponent(rsvp.eventInstance.id)}` }
      : null;
  if (!target) return 0;
  const notice = {
    kind: "registration-approved" as const,
    organisationId: target.organisationId,
    title: `You're in: ${target.title}`,
    body: "Your registration is confirmed and your ticket is ready.",
    dedupeKey: `registration-approved:${rsvp.id}`,
  };
  let reached = 0;
  if (rsvp.userId) reached += await queuePush(client, { userIds: [rsvp.userId] }, { ...notice, url: "/account/registrations" }, now);
  reached += await queuePush(client, { rsvpIds: [rsvp.id] }, { ...notice, url: target.path }, now);
  return reached;
}

type EventSnapshot = {
  status: EventStatus;
  startDateTime: Date;
  endDateTime: Date;
  location: string | null;
  isOnline: boolean;
};

export type EventChange = "cancelled" | "moved" | null;

/**
 * What a saved edit means for the guests: cancelled (a live event set to
 * Cancelled) or moved (a live event's start, end, place or online switch
 * changed). Nothing for drafts, offline events or events that have ended.
 */
export function eventChangeFor(before: EventSnapshot, after: EventSnapshot, now = new Date()): EventChange {
  if (before.status !== EventStatus.PUBLISHED) return null;
  if (before.endDateTime <= now && after.endDateTime <= now) return null;
  if (after.status === EventStatus.CANCELLED) return "cancelled";
  if (after.status !== EventStatus.PUBLISHED) return null;
  const moved =
    before.startDateTime.getTime() !== after.startDateTime.getTime() ||
    before.endDateTime.getTime() !== after.endDateTime.getTime() ||
    (before.location ?? "").trim() !== (after.location ?? "").trim() ||
    before.isOnline !== after.isOnline;
  return moved ? "moved" : null;
}

/** Event cancelled or moved: every guest who holds or waits for a place. */
export async function queueEventChangedPush(client: PushClient, eventId: string, change: Exclude<EventChange, null>, now = new Date()): Promise<number> {
  const event = await client.event.findUnique({
    where: { id: eventId },
    select: { title: true, slug: true, organisationId: true, startDateTime: true, endDateTime: true, timezone: true, location: true, isOnline: true, organisation: { select: { slug: true } } },
  });
  if (!event) return 0;
  const registrations = Prisma.sql`SELECT r."id" FROM "RSVP" AS r WHERE r."eventId" = ${eventId} AND r."status"::text IN (${Prisma.join(WAITING_OR_IN)})`;
  const accounts = Prisma.sql`SELECT r."userId" FROM "RSVP" AS r WHERE r."eventId" = ${eventId} AND r."userId" IS NOT NULL AND r."status"::text IN (${Prisma.join(WAITING_OR_IN)})`;
  const timeZone = safeTimeZone(event.timezone);
  const when = `${formatDayShort(event.startDateTime, timeZone, now)}, ${formatTime(event.startDateTime, timeZone)}`;
  const where = event.isOnline ? "online" : (event.location ?? "").trim();
  const notice =
    change === "cancelled"
      ? { title: `Cancelled: ${event.title}`, body: "The organisers cancelled this event.", dedupeKey: `event-cancelled:${eventId}` }
      : {
          title: `Changed: ${event.title}`,
          body: `Now ${when}${where ? `, ${where}` : ""}. Check the event page for details.`,
          // One notification per save that moves it (eventChangeFor skips saves
          // that change nothing). Keyed by the save's time, not only the new
          // values, so moving back to a time announced earlier is announced again.
          dedupeKey: `event-moved:${eventId}:${now.getTime()}:${shortHash(event.startDateTime.toISOString(), event.endDateTime.toISOString(), where)}`,
        };
  return queuePush(
    client,
    { userIds: accounts, rsvpIds: registrations },
    { kind: change === "cancelled" ? "event-cancelled" : "event-moved", organisationId: event.organisationId, url: eventPagePath(event.organisation.slug, event.slug), ...notice },
    now,
  );
}

type ProgrammeSession = { id: string; trackId: string; startDateTime: Date; endDateTime: Date; sortOrder: number; delayMinutes: number };

/** Each session's effective start (planned start plus the delay it inherits), by id. */
export function effectiveStarts(sessions: readonly ProgrammeSession[]): Map<string, number> {
  return new Map(effectiveEventProgram([...sessions]).map((session) => [session.id, session.effectiveStartDateTime.getTime()]));
}

/** The event's published sessions as the programme computes them. */
export async function loadProgrammeSessions(client: PushClient, eventId: string): Promise<ProgrammeSession[]> {
  return client.eventSession.findMany({
    where: { eventId, visibility: ContentVisibility.PUBLISHED },
    select: { id: true, trackId: true, startDateTime: true, endDateTime: true, sortOrder: true, delayMinutes: true },
  });
}

/**
 * A starred session moved or is running late (personal agenda, 4.1): every
 * published session whose effective start changed between the two
 * programme snapshots, that has not started, notifies the registrations
 * that starred it. A delay carries to later sessions of the same track, so
 * one delay can move several. Only while the event is live.
 */
export async function queueStarredSessionsMovedPush(
  client: PushClient,
  eventId: string,
  before: Map<string, number>,
  after: readonly ProgrammeSession[],
  now = new Date(),
): Promise<number> {
  const afterStarts = effectiveStarts(after);
  const changed = after.filter((session) => {
    const previous = before.get(session.id);
    const next = afterStarts.get(session.id);
    return previous !== undefined && next !== undefined && previous !== next && Math.min(previous, next) > now.getTime();
  });
  if (changed.length === 0) return 0;
  const event = await client.event.findUnique({
    where: { id: eventId },
    select: { slug: true, status: true, timezone: true, organisationId: true, organisation: { select: { slug: true } }, page: { select: { isPublished: true } } },
  });
  if (!event || event.status !== EventStatus.PUBLISHED || !event.page?.isPublished) return 0;
  const sessions = await client.eventSession.findMany({ where: { id: { in: changed.map((session) => session.id) } }, select: { id: true, title: true, slug: true } });
  const timeZone = safeTimeZone(event.timezone);
  let reached = 0;
  for (const session of sessions) {
    const previous = before.get(session.id)!;
    const next = afterStarts.get(session.id)!;
    const starred = Prisma.sql`SELECT a."rsvpId" FROM "AgendaItem" AS a JOIN "RSVP" AS r ON r."id" = a."rsvpId" WHERE a."sessionId" = ${session.id} AND r."status"::text <> 'REJECTED'`;
    const starredAccounts = Prisma.sql`SELECT r."userId" FROM "AgendaItem" AS a JOIN "RSVP" AS r ON r."id" = a."rsvpId" WHERE a."sessionId" = ${session.id} AND r."userId" IS NOT NULL AND r."status"::text <> 'REJECTED'`;
    reached += await queuePush(
      client,
      { userIds: starredAccounts, rsvpIds: starred },
      {
        kind: "session-moved",
        organisationId: event.organisationId,
        title: next > previous ? `Running late: ${session.title}` : `Moved: ${session.title}`,
        body: `Now starts at ${formatTime(new Date(next), timeZone)}, ${formatDayShort(new Date(next), timeZone, now)}.`,
        url: `${eventPagePath(event.organisation.slug, event.slug)}/sessions/${encodeURIComponent(session.slug)}`,
        // Per save, so a delay going 15 -> 0 -> 15 is announced each time.
        dedupeKey: `session-moved:${session.id}:${next}:${now.getTime()}`,
      },
      now,
    );
  }
  return reached;
}

/**
 * A new event from an organisation the person follows (3.3): sent with the
 * organiser's follower announcement, never on its own, to confirmed
 * followers who follow with their account.
 */
export async function queueFollowerNewEventPush(client: PushClient, organisationId: string, eventId: string, now = new Date()): Promise<number> {
  const event = await client.event.findFirst({
    where: { id: eventId, organisationId },
    select: { title: true, slug: true, startDateTime: true, timezone: true, organisation: { select: { name: true, slug: true } } },
  });
  if (!event) return 0;
  const followers = Prisma.sql`SELECT f."userId" FROM "OrganisationFollower" AS f WHERE f."organisationId" = ${organisationId} AND f."confirmedAt" IS NOT NULL AND f."userId" IS NOT NULL`;
  const timeZone = safeTimeZone(event.timezone);
  return queuePush(
    client,
    { userIds: followers },
    {
      kind: "follower-new-event",
      organisationId,
      title: `New from ${event.organisation.name}: ${event.title}`,
      body: `${formatDayShort(event.startDateTime, timeZone, now)}, ${formatTime(event.startDateTime, timeZone)}. Tap to see the event.`,
      url: eventPagePath(event.organisation.slug, event.slug),
      dedupeKey: `follower-new-event:${eventId}`,
    },
    now,
  );
}
