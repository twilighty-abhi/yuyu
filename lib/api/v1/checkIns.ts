import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { checkInDayFromDbDate } from "@/lib/checkInDays";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { encodeFeedCursor, type ApiFeedCursor } from "@/lib/api/v1/pagination";
import { checkInChangesResponseSchema } from "@/lib/api/v1/schemas";
import { FEED_SETTLE_SECONDS, nextFeedPosition } from "@/lib/api/v1/checkInFeed";

/*
 * Check-in changes since a cursor for the machine API (checkins:read,
 * docs/API.md). Two sources, read in one ordered query:
 *
 * - the door log (CheckInEvent): every check-in and undo of the event's
 *   registrations, whatever the device, positioned by `recordedAt` (rows
 *   written before that column existed fall back to their `occurredAt`);
 * - removed registrations (RsvpStatusChange rows with no new status), so a
 *   client drops check-ins it holds for a registration that no longer
 *   exists: a removed registration's door log rows lose their link to it.
 *
 * Only ids, the action, the day, the source and times are read: never the
 * acting staff member, the ticket token or anything about the person.
 * Positions are handed out only once settled (lib/api/v1/checkInFeed.ts).
 */

type ChangeRow = {
  id: string;
  type: "CHECKED_IN" | "CHECK_IN_UNDONE" | "REGISTRATION_REMOVED";
  registrationId: string;
  occurredAt: Date;
  day: Date | null;
  source: string | null;
  position: Date;
};

/** Changes after `from` (or from the start), oldest first; null when the event is not this organisation's. */
export async function listApiCheckInChanges(
  organisationId: string,
  eventId: string,
  options: { limit: number; from: ApiFeedCursor | null },
) {
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId }, select: { id: true } });
  if (!event) return null;
  const { limit, from } = options;

  const [{ horizon }] = await prisma.$queryRaw<Array<{ horizon: Date }>>`
    SELECT ((now() AT TIME ZONE 'UTC') - make_interval(secs => ${FEED_SETTLE_SECONDS}))::timestamp(3) AS "horizon"
  `;
  const after = from
    ? Prisma.sql`AND (c."position", c."id" COLLATE "C") > (${sqlUtcTimestamp(from.at)}, ${from.id} COLLATE "C")`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<ChangeRow[]>`
    SELECT c."id", c."type", c."registrationId", c."occurredAt", c."day", c."source", c."position"
    FROM (
      SELECT ce."id", ce."action" AS "type", ce."rsvpId" AS "registrationId", ce."occurredAt", ce."day", ce."source",
             COALESCE(ce."recordedAt", ce."occurredAt") AS "position"
      FROM "CheckInEvent" ce
      JOIN "RSVP" r ON r."id" = ce."rsvpId"
      WHERE r."eventId" = ${event.id} AND ce."action" IN ('CHECKED_IN', 'CHECK_IN_UNDONE')
      UNION ALL
      SELECT sc."id", 'REGISTRATION_REMOVED', sc."rsvpId",
             date_trunc('milliseconds', sc."occurredAt")::timestamp(3), NULL::date, NULL::text,
             date_trunc('milliseconds', sc."occurredAt")::timestamp(3)
      FROM "RsvpStatusChange" sc
      WHERE sc."eventId" = ${event.id} AND sc."toStatus" IS NULL
    ) c
    WHERE c."position" < ${sqlUtcTimestamp(horizon)} ${after}
    ORDER BY c."position", c."id" COLLATE "C"
    LIMIT ${limit + 1}
  `;

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const next = nextFeedPosition({ from, lastRow: last ? { at: last.position, id: last.id } : null, hasMore, horizon });
  return checkInChangesResponseSchema.parse({
    data: page.map((row) => ({
      id: row.id,
      type: row.type,
      registrationId: row.registrationId,
      occurredAt: row.occurredAt.toISOString(),
      recordedAt: row.position.toISOString(),
      day: row.day ? checkInDayFromDbDate(row.day) : null,
      source: row.source,
    })),
    pagination: { nextCursor: encodeFeedCursor(next), hasMore },
  });
}
