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
  // page does) before the page is cut. Only the timing columns are read for
  // that; the public fields are then read for the page's sessions alone.
  const timings = await prisma.eventSession.findMany({
    where: { eventId: id, visibility: ContentVisibility.PUBLISHED },
    select: { id: true, trackId: true, startDateTime: true, endDateTime: true, sortOrder: true, delayMinutes: true },
  });
  const ordered = effectiveEventProgram(timings).sort(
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
  const details = page.length
    ? await prisma.eventSession.findMany({
        where: { id: { in: page.map((session) => session.id) }, eventId: id, visibility: ContentVisibility.PUBLISHED },
        select: {
          id: true,
          title: true,
          slug: true,
          descriptionHtml: true,
          type: true,
          track: { select: { id: true, name: true } },
          speakers: {
            where: { speaker: { visibility: ContentVisibility.PUBLISHED } },
            orderBy: { sortOrder: "asc" },
            select: { speakerId: true },
          },
        },
      })
    : [];
  const detailsById = new Map(details.map((session) => [session.id, session]));
  const data = page.flatMap((session) => {
    // A session unpublished between the two reads is left out of this page.
    const detail = detailsById.get(session.id);
    if (!detail) return [];
    return [{
      id: session.id,
      title: detail.title,
      slug: detail.slug,
      descriptionHtml: detail.descriptionHtml,
      type: detail.type,
      track: { id: detail.track.id, name: detail.track.name },
      startDateTime: session.startDateTime.toISOString(),
      endDateTime: session.endDateTime.toISOString(),
      delayMinutes: session.delayMinutes,
      effectiveStartDateTime: session.effectiveStartDateTime.toISOString(),
      effectiveEndDateTime: session.effectiveEndDateTime.toISOString(),
      speakerIds: detail.speakers.map((link) => link.speakerId),
    }];
  });
  return sessionsResponseSchema.parse({
    data,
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
