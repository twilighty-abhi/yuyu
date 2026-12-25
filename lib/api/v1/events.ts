import "server-only";
import { checkInDayFromDbDate } from "@/lib/checkInDays";

import { RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { encodeCursor, type ApiCursor } from "@/lib/api/v1/pagination";
import {
  eventDtoSchema,
  eventResponseSchema,
  eventsResponseSchema,
  participantsResponseSchema,
} from "@/lib/api/v1/schemas";
import type { ParticipantAttendance } from "@/lib/api/v1/schemas";

const eventSelect = {
  id: true,
  title: true,
  slug: true,
  description: true,
  tags: true,
  coverImageUrl: true,
  startDateTime: true,
  endDateTime: true,
  timezone: true,
  location: true,
  mapLinkUrl: true,
  isOnline: true,
  capacity: true,
  status: true,
  privacyType: true,
  registrationMode: true,
  eventGroupId: true,
  groupRole: true,
  createdAt: true,
} as const;

function eventDto(event: Awaited<ReturnType<typeof findEventRecord>>) {
  if (!event) return null;
  const { eventGroupId, groupRole, ...fields } = event;
  return eventDtoSchema.parse({
    ...fields,
    eventGroup: eventGroupId && groupRole ? { id: eventGroupId, role: groupRole } : null,
    startDateTime: event.startDateTime.toISOString(),
    endDateTime: event.endDateTime.toISOString(),
    createdAt: event.createdAt.toISOString(),
  });
}

async function findEventRecord(organisationId: string, eventId: string) {
  return prisma.event.findFirst({
    where: { id: eventId, organisationId },
    select: eventSelect,
  });
}

export async function getApiEvent(organisationId: string, eventId: string) {
  const event = await findEventRecord(organisationId, eventId);
  return event ? eventResponseSchema.parse({ data: eventDto(event) }) : null;
}

export async function listApiEvents(
  organisationId: string,
  limit: number,
  cursor: ApiCursor | null,
) {
  const rows = await prisma.event.findMany({
    where: {
      organisationId,
      ...(cursor ? {
        OR: [
          { createdAt: { lt: new Date(cursor.timestamp) } },
          { createdAt: new Date(cursor.timestamp), id: { lt: cursor.id } },
        ],
      } : {}),
    },
    select: eventSelect,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return eventsResponseSchema.parse({
    data: page.map((event) => eventDto(event)),
    pagination: { nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null },
  });
}

export async function listApiParticipants(
  organisationId: string,
  eventId: string,
  limit: number,
  cursor: ApiCursor | null,
  attendance: ParticipantAttendance = "all",
  includeAttendance = false,
) {
  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId },
    select: { id: true, dailyCheckIn: true },
  });
  if (!event) return null;
  const withDays = includeAttendance && event.dailyCheckIn;

  const rows = await prisma.rSVP.findMany({
    where: {
      eventId: event.id,
      status: RsvpStatus.CONFIRMED,
      ...(attendance === "checked_in" ? { checkedInAt: { not: null } } : {}),
      ...(attendance === "not_checked_in" ? { checkedInAt: null } : {}),
      ...(cursor ? {
        OR: [
          { createdAt: { lt: new Date(cursor.timestamp) } },
          { createdAt: new Date(cursor.timestamp), id: { lt: cursor.id } },
        ],
      } : {}),
    },
    select: {
      id: true,
      guestName: true,
      createdAt: true,
      checkedInAt: true,
      user: { select: { name: true } },
      dayCheckIns: withDays ? { select: { day: true, checkedInAt: true }, orderBy: { day: "asc" } } : false,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return participantsResponseSchema.parse({
    data: page.map((row) => ({
      id: row.id,
      displayName: row.user?.name?.trim() || row.guestName?.trim() || "Participant",
      registeredAt: row.createdAt.toISOString(),
      ...(includeAttendance ? { checkedInAt: row.checkedInAt?.toISOString() ?? null } : {}),
      ...(withDays ? { dayCheckIns: (row.dayCheckIns ?? []).map((entry) => ({ date: checkInDayFromDbDate(entry.day), checkedInAt: entry.checkedInAt.toISOString() })) } : {}),
    })),
    pagination: { nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null },
  });
}
