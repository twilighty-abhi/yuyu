import "server-only";

import { cache } from "react";
import { prisma } from "@/lib/db";
import { loadSessionStarCounts } from "@/lib/core/agenda";

/*
 * Analytics for session check-in (docs/SESSION_CHECK_IN.md): attendance per
 * session against how many guests starred it in their personal agenda.
 * Counts only, never who; declined registrations' stars don't count (as in
 * the schedule editor). Callers hold `canViewAnalytics`.
 */

export type SessionAttendanceRow = {
  sessionId: string;
  title: string;
  trackName: string;
  /** Planned start, ISO. */
  start: string;
  /** Guests checked in to the session's list. */
  attended: number;
  /** Guests who starred the session; null when personal agendas are off for the event. */
  starred: number | null;
  /** Of those who starred it, how many were checked in; null when agendas are off. */
  starredAttended: number | null;
  /** The list is archived (tracking turned off, or the session unpublished); its check-ins stay. */
  archived: boolean;
};

/** Session lists that are open or hold check-ins, in programme order. Empty when the event never tracked sessions. */
export const loadSessionAttendance = cache(async (eventId: string, agendaEnabled: boolean): Promise<SessionAttendanceRow[]> => {
  const lists = await prisma.checkInList.findMany({
    where: { eventId, sessionId: { not: null } },
    select: { id: true, archived: true, session: { select: { id: true, title: true, startDateTime: true, sortOrder: true, track: { select: { name: true } } } } },
  });
  if (lists.length === 0) return [];
  const [counts, stars, starredCame] = await Promise.all([
    prisma.checkInListRecord.groupBy({ by: ["listId"], where: { listId: { in: lists.map((list) => list.id) } }, _count: { _all: true } }),
    agendaEnabled ? loadSessionStarCounts(eventId) : Promise.resolve(null),
    // Check-ins by guests who starred that same session (declined registrations left out, like the star counts).
    agendaEnabled
      ? prisma.$queryRaw<Array<{ listId: string; count: number }>>`
          SELECT l."id" AS "listId", COUNT(*)::int AS "count"
          FROM "CheckInList" l
          JOIN "CheckInListRecord" r ON r."listId" = l."id"
          JOIN "AgendaItem" a ON a."rsvpId" = r."rsvpId" AND a."sessionId" = l."sessionId"
          JOIN "RSVP" g ON g."id" = r."rsvpId"
          WHERE l."eventId" = ${eventId} AND l."sessionId" IS NOT NULL AND g."status" <> 'REJECTED'
          GROUP BY l."id"
        `
      : Promise.resolve([]),
  ]);
  const attendedByList = new Map(counts.map((row) => [row.listId, row._count._all]));
  const starredCameByList = new Map(starredCame.map((row) => [row.listId, row.count]));
  return lists
    .filter((list) => list.session && (!list.archived || (attendedByList.get(list.id) ?? 0) > 0))
    .sort((a, b) => a.session!.startDateTime.getTime() - b.session!.startDateTime.getTime() || a.session!.sortOrder - b.session!.sortOrder || a.id.localeCompare(b.id))
    .map((list) => ({
      sessionId: list.session!.id,
      title: list.session!.title,
      trackName: list.session!.track.name,
      start: list.session!.startDateTime.toISOString(),
      attended: attendedByList.get(list.id) ?? 0,
      starred: stars ? stars.get(list.session!.id) ?? 0 : null,
      starredAttended: stars ? starredCameByList.get(list.id) ?? 0 : null,
      archived: list.archived,
    }));
});
