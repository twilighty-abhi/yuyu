import "server-only";

import { cache } from "react";
import { prisma } from "@/lib/db";
import { checkInDayFromDbDate, checkInDayToDbDate, currentCheckInDay, eventCheckInDays, type CheckInDayEvent } from "@/lib/checkInDays";
import { loadCheckInLists } from "@/lib/eventDashboard/checkInLists";
import {
  LIVE_MAX_LISTS,
  foldDoorSources,
  operatorRows,
  summariseMinutes,
  type DoorSourceCounts,
  type LiveDoor,
  type MinuteCount,
  type MinuteSummary,
  type OperatorRow,
} from "@/components/event-dashboard/analytics/doorOps";

/*
 * Door operations for the event Analytics tab and the "Live now" card
 * (GET /api/events/:eventId/analytics/live). The event has already been
 * resolved inside its organisation and the caller holds `canViewAnalytics`;
 * operator names are loaded only when the caller says the viewer is an
 * organisation owner/admin. Everything is counted in PostgreSQL and leaves
 * as counts and times: never guests, emails, tokens or answers.
 *
 * `CheckInEvent` has no event id, so history is reached through the event's
 * registrations (`RSVP_eventId_idx`, then `CheckInEvent_rsvpId_occurredAt_idx`
 * once per registration). A walk-in whose only check-in was undone is deleted
 * with its registration, so both of its history rows fall out of scope.
 */

/** Active minutes read per event (or per list), at most: one week of minutes. */
export const MINUTE_ROW_CAP = 10_080;

export type DoorDay = { date: string; number: number; label: string } & MinuteSummary;
export type DoorList = { id: string; name: string; archived: boolean } & MinuteSummary;

export type DoorOps = MinuteSummary & {
  sources: DoorSourceCounts;
  /** Accounts that checked at least one guest in (stations excluded). */
  staff: number;
  /** Whether any check-in came from a door station. */
  station: boolean;
  /** Per-account rows, for owners and admins only; null for everyone else. */
  operators: { rows: OperatorRow[]; others: { people: number; checkIns: number; undos: number } | null } | null;
  /** Events with a check-in each day: every day of the event, in order. */
  days: DoorDay[] | null;
  /** Custom check-in lists that have any history, in the lists' order. */
  lists: DoorList[];
  /** True when the minute series hit `MINUTE_ROW_CAP` (peaks then cover its first week). */
  truncated: boolean;
};

type DoorEvent = CheckInDayEvent & { id: string; dailyCheckIn: boolean };

type MinuteRow = { minute: Date; day: Date | null; checkIns: number; undos: number };

export const loadDoorOps = cache(async (event: DoorEvent, includeOperatorNames: boolean): Promise<DoorOps | null> => {
  // Two index probes first, so an event nobody has been checked into yet
  // (most of an event's life) never pays for the history joins below.
  const [anyEntry, anyList] = await Promise.all([
    prisma.rSVP.findFirst({ where: { eventId: event.id, checkedInAt: { not: null } }, select: { id: true } }),
    prisma.checkInListEvent.findFirst({ where: { list: { eventId: event.id } }, select: { id: true } }),
  ]);
  if (!anyEntry && !anyList) return null;

  const [minuteRows, sourceRows, actorRows, listRows] = await Promise.all([
    prisma.$queryRaw<MinuteRow[]>`
      SELECT date_trunc('minute', ce."occurredAt") AS "minute", ce."day" AS "day",
        COUNT(*) FILTER (WHERE ce."action" = 'CHECKED_IN')::int AS "checkIns",
        COUNT(*) FILTER (WHERE ce."action" = 'CHECK_IN_UNDONE')::int AS "undos"
      FROM "RSVP" r
      JOIN "CheckInEvent" ce ON ce."rsvpId" = r."id"
      WHERE r."eventId" = ${event.id}
      GROUP BY 1, 2
      ORDER BY 1, 2
      LIMIT ${MINUTE_ROW_CAP + 1}
    `,
    prisma.$queryRaw<Array<{ source: string; count: number }>>`
      SELECT ce."source", COUNT(*)::int AS "count"
      FROM "RSVP" r
      JOIN "CheckInEvent" ce ON ce."rsvpId" = r."id"
      WHERE r."eventId" = ${event.id} AND ce."action" = 'CHECKED_IN'
      GROUP BY ce."source"
    `,
    prisma.$queryRaw<Array<{ actorUserId: string | null; station: boolean; api: boolean; checkIns: number; undos: number }>>`
      SELECT ce."actorUserId", (ce."actorUserId" IS NULL AND ce."source" = 'venue-station') AS "station",
        (ce."actorUserId" IS NULL AND ce."source" = 'api') AS "api",
        COUNT(*) FILTER (WHERE ce."action" = 'CHECKED_IN')::int AS "checkIns",
        COUNT(*) FILTER (WHERE ce."action" = 'CHECK_IN_UNDONE')::int AS "undos"
      FROM "RSVP" r
      JOIN "CheckInEvent" ce ON ce."rsvpId" = r."id"
      WHERE r."eventId" = ${event.id}
      GROUP BY 1, 2, 3
    `,
    prisma.$queryRaw<Array<{ listId: string; minute: Date; checkIns: number; undos: number }>>`
      SELECT l."id" AS "listId", date_trunc('minute', le."occurredAt") AS "minute",
        COUNT(*) FILTER (WHERE le."action" = 'CHECKED_IN')::int AS "checkIns",
        COUNT(*) FILTER (WHERE le."action" = 'CHECK_IN_UNDONE')::int AS "undos"
      FROM "CheckInList" l
      JOIN "CheckInListEvent" le ON le."listId" = l."id"
      WHERE l."eventId" = ${event.id} AND l."sessionId" IS NULL
      GROUP BY 1, 2
      ORDER BY 2, 1
      LIMIT ${MINUTE_ROW_CAP + 1}
    `,
  ]);
  if (minuteRows.length === 0 && listRows.length === 0) return null;

  const truncated = minuteRows.length > MINUTE_ROW_CAP || listRows.length > MINUTE_ROW_CAP;
  const minutes = minuteRows.slice(0, MINUTE_ROW_CAP);

  // One series for the whole event (a minute can hold rows for two days when a
  // day is checked in late), and one per day on events with a check-in each day.
  const merged = new Map<number, MinuteCount>();
  const byDay = new Map<string, MinuteCount[]>();
  for (const row of minutes) {
    const key = row.minute.getTime();
    const entry = merged.get(key) ?? { minute: row.minute, checkIns: 0, undos: 0 };
    entry.checkIns += row.checkIns;
    entry.undos += row.undos;
    merged.set(key, entry);
    if (row.day) {
      const date = checkInDayFromDbDate(row.day);
      const list = byDay.get(date) ?? [];
      list.push({ minute: row.minute, checkIns: row.checkIns, undos: row.undos });
      byDay.set(date, list);
    }
  }

  const days = event.dailyCheckIn
    ? eventCheckInDays(event).map((day) => ({ date: day.date, number: day.number, label: day.label, ...summariseMinutes(byDay.get(day.date) ?? []) }))
    : null;

  const staffIds = actorRows.filter((row) => row.actorUserId && row.checkIns > 0).map((row) => row.actorUserId!);
  const station = actorRows.some((row) => row.station && row.checkIns > 0);
  let operators: DoorOps["operators"] = null;
  if (includeOperatorNames) {
    const ids = actorRows.flatMap((row) => (row.actorUserId ? [row.actorUserId] : []));
    // Names only, never emails: the operators are this organisation's members and collaborators.
    const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map((user) => [user.id, user.name]));
    operators = operatorRows(actorRows.map((row) => ({ ...row, name: row.actorUserId ? names.get(row.actorUserId) ?? null : null })));
  }

  let lists: DoorList[] = [];
  if (listRows.length > 0) {
    // Organisers' own lists; sessions have their own card (docs/SESSION_CHECK_IN.md).
    const listMeta = await prisma.checkInList.findMany({
      where: { eventId: event.id, sessionId: null },
      orderBy: [{ archived: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true, name: true, archived: true },
    });
    const byList = new Map<string, MinuteCount[]>();
    for (const row of listRows.slice(0, MINUTE_ROW_CAP)) {
      const list = byList.get(row.listId) ?? [];
      list.push({ minute: row.minute, checkIns: row.checkIns, undos: row.undos });
      byList.set(row.listId, list);
    }
    lists = listMeta.filter((list) => byList.has(list.id)).map((list) => ({ ...list, ...summariseMinutes(byList.get(list.id)!) }));
  }

  return {
    ...summariseMinutes([...merged.values()]),
    sources: foldDoorSources(sourceRows),
    staff: staffIds.length,
    station,
    operators,
    days,
    lists,
    truncated,
  };
});

type LiveEvent = CheckInDayEvent & { id: string; dailyCheckIn: boolean };

/**
 * The "Live now" numbers. Every count uses an index range rather than the
 * check-in history: entry check-ins through `RSVP(eventId, checkedInAt, id)`
 * and, on events with a check-in each day, today's rows through
 * `RsvpDayCheckIn(eventId, day, checkedInAt, id)`. Offline check-ins count
 * at the time they happened, as everywhere else.
 */
export async function loadLiveDoor(event: LiveEvent, now: Date): Promise<LiveDoor> {
  const since15 = new Date(now.getTime() - 15 * 60_000);
  const since60 = new Date(now.getTime() - 60 * 60_000);
  const today = event.dailyCheckIn ? currentCheckInDay(event, now) : null;
  const day = today ? checkInDayToDbDate(today.date) : null;

  const [going, checkedIn, last15, last60, hasLists] = await Promise.all([
    prisma.rSVP.count({ where: { eventId: event.id, status: "CONFIRMED" } }),
    day
      ? prisma.rsvpDayCheckIn.count({ where: { eventId: event.id, day } })
      : prisma.rSVP.count({ where: { eventId: event.id, checkedInAt: { not: null } } }),
    day
      ? prisma.rsvpDayCheckIn.count({ where: { eventId: event.id, day, checkedInAt: { gte: since15, lte: now } } })
      : prisma.rSVP.count({ where: { eventId: event.id, checkedInAt: { gte: since15, lte: now } } }),
    day
      ? prisma.rsvpDayCheckIn.count({ where: { eventId: event.id, day, checkedInAt: { gte: since60, lte: now } } })
      : prisma.rSVP.count({ where: { eventId: event.id, checkedInAt: { gte: since60, lte: now } } }),
    prisma.checkInList.findFirst({ where: { eventId: event.id, archived: false, sessionId: null }, select: { id: true } }),
  ]);

  const lists = hasLists
    ? (await loadCheckInLists(event.id))
        .filter((list) => !list.archived && list.sessionId === null)
        .slice(0, LIVE_MAX_LISTS)
        .map((list) => ({ id: list.id, collected: list.collected, eligible: list.eligible }))
    : [];

  return {
    asOf: now.toISOString(),
    going,
    checkedIn,
    day: today?.number ?? null,
    arrivalsLast15Minutes: last15,
    arrivalsLastHour: last60,
    lists,
  };
}
