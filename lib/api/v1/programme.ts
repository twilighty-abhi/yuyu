import "server-only";

import { ContentVisibility } from "@prisma/client";
import { prisma } from "@/lib/db";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { encodeCursor, encodeOrderCursor, type ApiCursor, type ApiOrderCursor } from "@/lib/api/v1/pagination";
import { sessionsResponseSchema, speakersResponseSchema } from "@/lib/api/v1/schemas";

/*
 * The event programme for the machine API (programme:read). Only what the
 * public event website can show: sessions and speakers the organiser set to
 * Published, with their public fields. Drafts and hidden entries, sort
 * internals and anything about who registered are never read.
 */

async function findEventId(organisationId: string, eventId: string) {
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId }, select: { id: true } });
  return event?.id ?? null;
}

/** Published sessions, earliest first; null when the event is not this organisation's. */
export async function listApiSessions(organisationId: string, eventId: string, limit: number, cursor: ApiCursor | null) {
  const id = await findEventId(organisationId, eventId);
  if (!id) return null;
  // Effective times carry lateness from earlier sessions in the same track,
  // so they are computed over the whole published programme (as the public
  // page does) before the page is cut.
  const sessions = await prisma.eventSession.findMany({
    where: { eventId: id, visibility: ContentVisibility.PUBLISHED },
    select: {
      id: true,
      title: true,
      slug: true,
      descriptionHtml: true,
      type: true,
      startDateTime: true,
      endDateTime: true,
      sortOrder: true,
      delayMinutes: true,
      trackId: true,
      track: { select: { id: true, name: true } },
      speakers: {
        where: { speaker: { visibility: ContentVisibility.PUBLISHED } },
        orderBy: { sortOrder: "asc" },
        select: { speakerId: true },
      },
    },
  });
  const ordered = effectiveEventProgram(sessions).sort(
    (a, b) => a.startDateTime.getTime() - b.startDateTime.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const after = cursor
    ? ordered.filter((session) => {
        const at = new Date(cursor.timestamp).getTime();
        const start = session.startDateTime.getTime();
        return start > at || (start === at && session.id > cursor.id);
      })
    : ordered;
  const page = after.slice(0, limit);
  const last = page.at(-1);
  return sessionsResponseSchema.parse({
    data: page.map((session) => ({
      id: session.id,
      title: session.title,
      slug: session.slug,
      descriptionHtml: session.descriptionHtml,
      type: session.type,
      track: { id: session.track.id, name: session.track.name },
      startDateTime: session.startDateTime.toISOString(),
      endDateTime: session.endDateTime.toISOString(),
      delayMinutes: session.delayMinutes,
      effectiveStartDateTime: session.effectiveStartDateTime.toISOString(),
      effectiveEndDateTime: session.effectiveEndDateTime.toISOString(),
      speakerIds: session.speakers.map((link) => link.speakerId),
    })),
    pagination: { nextCursor: after.length > limit && last ? encodeCursor(last.startDateTime, last.id) : null },
  });
}

/** Published speakers in the organiser's order; null when the event is not this organisation's. */
export async function listApiSpeakers(organisationId: string, eventId: string, limit: number, cursor: ApiOrderCursor | null) {
  const id = await findEventId(organisationId, eventId);
  if (!id) return null;
  const rows = await prisma.eventSpeaker.findMany({
    where: {
      eventId: id,
      visibility: ContentVisibility.PUBLISHED,
      ...(cursor ? {
        OR: [
          { sortOrder: { gt: cursor.order } },
          { sortOrder: cursor.order, id: { gt: cursor.id } },
        ],
      } : {}),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      headline: true,
      organisation: true,
      photoUrl: true,
      bioHtml: true,
      websiteUrl: true,
      linkedinUrl: true,
      xUrl: true,
      sortOrder: true,
      sessions: {
        where: { session: { visibility: ContentVisibility.PUBLISHED } },
        orderBy: [{ session: { startDateTime: "asc" } }, { eventSessionId: "asc" }],
        select: { eventSessionId: true },
      },
    },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return speakersResponseSchema.parse({
    data: page.map((speaker) => ({
      id: speaker.id,
      name: speaker.name,
      slug: speaker.slug,
      headline: speaker.headline,
      organisation: speaker.organisation,
      photoUrl: speaker.photoUrl,
      bioHtml: speaker.bioHtml,
      websiteUrl: speaker.websiteUrl,
      linkedinUrl: speaker.linkedinUrl,
      xUrl: speaker.xUrl,
      sessionIds: speaker.sessions.map((link) => link.eventSessionId),
    })),
    pagination: { nextCursor: hasMore && last ? encodeOrderCursor(last.sortOrder, last.id) : null },
  });
}
