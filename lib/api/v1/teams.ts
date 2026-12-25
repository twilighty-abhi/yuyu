import "server-only";

import type { RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { encodeCursor, type ApiCursor } from "@/lib/api/v1/pagination";
import { teamsResponseSchema } from "@/lib/api/v1/schemas";

/*
 * Teams of a team-registration event for the machine API (teams:read).
 * Name, status, size and the "looking for members" flag only: the join
 * token, the manage-token digest, the leader and the members' names,
 * emails and answers are never selected.
 */

/** Teams newest first; null when the event is not this organisation's. An individual event has none. */
export async function listApiTeams(
  organisationId: string,
  eventId: string,
  options: { limit: number; cursor: ApiCursor | null; status?: RsvpStatus },
) {
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId }, select: { id: true } });
  if (!event) return null;
  const { limit, cursor, status } = options;
  const rows = await prisma.team.findMany({
    where: {
      eventId: event.id,
      ...(status ? { status } : {}),
      ...(cursor ? {
        OR: [
          { createdAt: { lt: new Date(cursor.timestamp) } },
          { createdAt: new Date(cursor.timestamp), id: { lt: cursor.id } },
        ],
      } : {}),
    },
    select: {
      id: true,
      name: true,
      status: true,
      lookingForMembers: true,
      createdAt: true,
      _count: { select: { members: true } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return teamsResponseSchema.parse({
    data: page.map((team) => ({
      id: team.id,
      name: team.name,
      status: team.status,
      memberCount: team._count.members,
      lookingForMembers: team.lookingForMembers,
      createdAt: team.createdAt.toISOString(),
    })),
    pagination: { nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null },
  });
}
