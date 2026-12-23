import "server-only";

import { cache } from "react";
import { prisma } from "@/lib/db";
import { MAX_EVENTS_PER_GROUP } from "@/lib/eventGroupRules";
import { safeTimeZone } from "@/lib/timeZone";
import { isCountedStatus, type BookingDay, type CheckInDay, type GroupEventStats, type PassCounts, type PassFunnelCounts } from "@/lib/eventGroupAnalyticsMetrics";

/*
 * Event-group analytics read model (docs/EVENT_GROUPS.md, "Group analytics").
 * The caller has already resolved the organisation and checked that the
 * viewer is one of its owners or admins. The group is looked up inside that
 * organisation, so another organisation's group id gives null. Everything is
 * aggregated in PostgreSQL and only counts leave this module: no names,
 * emails, scan codes, view or manage tokens, guardian details or answers.
 * Crew registrations are left out everywhere.
 */

/** At most this many days of bookings and of check-ins are read, newest first. */
export const GROUP_ANALYTICS_MAX_DAYS = 731;

export type GroupAnalytics = {
  timeZone: string;
  events: GroupEventStats[];
  passes: PassCounts;
  bookingSizes: Array<{ people: number; bookings: number }>;
  bookingDays: BookingDay[];
  checkInDays: CheckInDay[];
  funnel: PassFunnelCounts;
  /** Set when an owner or admin removed personal details: minor flags and ages may be gone. */
  personalDataRemovedAt: Date | null;
};

type EventCountRow = { eventId: string; confirmed: number; waitlisted: number; pending: number; checkedIn: number; walkIns: number; preBookedCheckedIn: number };

export const loadGroupAnalytics = cache(async (organisationId: string, groupId: string): Promise<GroupAnalytics | null> => {
  const group = await prisma.eventGroup.findFirst({
    where: { id: groupId, organisationId },
    select: { id: true, timezone: true, personalDataRemovedAt: true },
  });
  if (!group) return null;
  const timeZone = safeTimeZone(group.timezone);

  const events = await prisma.event.findMany({
    where: { eventGroupId: group.id, organisationId },
    orderBy: [{ startDateTime: "asc" }, { id: "asc" }],
    take: MAX_EVENTS_PER_GROUP,
    select: { id: true, title: true, status: true, groupRole: true, capacity: true, dailyCheckIn: true },
  });
  const members = events.filter((event): event is typeof event & { groupRole: NonNullable<typeof event.groupRole> } => event.groupRole != null);
  const allIds = members.map((event) => event.id);
  const counted = members.filter((event) => isCountedStatus(event.status));
  const countedIds = counted.map((event) => event.id);
  const mainIds = counted.filter((event) => event.groupRole === "MAIN_ENTRY").map((event) => event.id);
  const activityIds = counted.filter((event) => event.groupRole === "ACTIVITY").map((event) => event.id);
  const dailyIds = counted.filter((event) => event.dailyCheckIn).map((event) => event.id);
  const wholeEventIds = counted.filter((event) => !event.dailyCheckIn).map((event) => event.id);

  // `= ANY(array)` keeps every query valid when a list is empty.
  const [eventCounts, holders, passRows, sizeRows, bookingDayRows, checkInDayRows, funnelRows] = await Promise.all([
    prisma.$queryRaw<EventCountRow[]>`
      SELECT r."eventId" AS "eventId",
        count(*) FILTER (WHERE r."status" = 'CONFIRMED')::int AS "confirmed",
        count(*) FILTER (WHERE r."status" = 'WAITLISTED')::int AS "waitlisted",
        count(*) FILTER (WHERE r."status" = 'PENDING_APPROVAL')::int AS "pending",
        count(*) FILTER (WHERE r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL)::int AS "checkedIn",
        count(*) FILTER (WHERE r."status" = 'CONFIRMED' AND r."isWalkIn")::int AS "walkIns",
        count(*) FILTER (WHERE r."status" = 'CONFIRMED' AND NOT r."isWalkIn" AND r."checkedInAt" IS NOT NULL)::int AS "preBookedCheckedIn"
      FROM "RSVP" r
      WHERE r."eventId" = ANY(${allIds}::text[]) AND r."isCrew" = false
      GROUP BY r."eventId"`,
    prisma.$queryRaw<Array<{ eventId: string; holders: number }>>`
      WITH main AS (
        SELECT DISTINCT r."passId" FROM "RSVP" r
        WHERE r."eventId" = ANY(${mainIds}::text[]) AND r."status" = 'CONFIRMED' AND r."passId" IS NOT NULL
      )
      SELECT r."eventId" AS "eventId", count(*)::int AS "holders"
      FROM "RSVP" r JOIN main m ON m."passId" = r."passId"
      WHERE r."eventId" = ANY(${activityIds}::text[]) AND r."status" = 'CONFIRMED'
      GROUP BY r."eventId"`,
    prisma.$queryRaw<PassCounts[]>`
      SELECT count(*)::int AS "passes",
        count(*) FILTER (WHERE p."isChild")::int AS "children",
        count(*) FILTER (WHERE p."isMinor")::int AS "minors",
        count(*) FILTER (WHERE p."age" BETWEEN 0 AND 4)::int AS "age0to4",
        count(*) FILTER (WHERE p."age" BETWEEN 5 AND 9)::int AS "age5to9",
        count(*) FILTER (WHERE p."age" BETWEEN 10 AND 14)::int AS "age10to14",
        count(*) FILTER (WHERE p."age" BETWEEN 15 AND 17)::int AS "age15to17",
        count(*) FILTER (WHERE p."age" >= 18)::int AS "age18plus",
        count(*) FILTER (WHERE p."isChild" AND p."age" IS NULL)::int AS "childAgeUnknown"
      FROM "Pass" p
      WHERE p."eventGroupId" = ${group.id}`,
    prisma.$queryRaw<Array<{ people: number; bookings: number }>>`
      SELECT s."people"::int AS "people", count(*)::int AS "bookings"
      FROM (
        SELECT b."id", count(p."id") AS "people"
        FROM "PassBooking" b LEFT JOIN "Pass" p ON p."bookingId" = b."id"
        WHERE b."eventGroupId" = ${group.id}
        GROUP BY b."id"
      ) s
      GROUP BY s."people"
      ORDER BY s."people"`,
    // Prisma stores UTC wall-clock timestamps: read them as UTC, then as the group's local date.
    prisma.$queryRaw<BookingDay[]>`
      SELECT s."day", sum(s."bookings")::int AS "bookings", sum(s."passes")::int AS "passes"
      FROM (
        SELECT to_char((b."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS "day", 1 AS "bookings", 0 AS "passes"
        FROM "PassBooking" b WHERE b."eventGroupId" = ${group.id}
        UNION ALL
        SELECT to_char((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone}, 'YYYY-MM-DD'), 0, 1
        FROM "Pass" p WHERE p."eventGroupId" = ${group.id}
      ) s
      GROUP BY s."day"
      ORDER BY s."day" DESC
      LIMIT ${GROUP_ANALYTICS_MAX_DAYS}`,
    // A per-day event counts each operating day it checked someone in; any other event counts its check-in date.
    prisma.$queryRaw<CheckInDay[]>`
      SELECT s."day",
        count(*) FILTER (WHERE s."role" = 'MAIN_ENTRY')::int AS "mainEntry",
        count(*) FILTER (WHERE s."role" = 'ACTIVITY')::int AS "activities"
      FROM (
        SELECT to_char((r."checkedInAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS "day", e."groupRole"::text AS "role"
        FROM "RSVP" r JOIN "Event" e ON e."id" = r."eventId"
        WHERE r."eventId" = ANY(${wholeEventIds}::text[]) AND r."isCrew" = false AND r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL
        UNION ALL
        SELECT to_char(d."day", 'YYYY-MM-DD'), e."groupRole"::text
        FROM "RsvpDayCheckIn" d JOIN "RSVP" r ON r."id" = d."rsvpId" JOIN "Event" e ON e."id" = d."eventId"
        WHERE d."eventId" = ANY(${dailyIds}::text[]) AND r."isCrew" = false AND r."status" = 'CONFIRMED'
      ) s
      GROUP BY s."day"
      ORDER BY s."day" DESC
      LIMIT ${GROUP_ANALYTICS_MAX_DAYS}`,
    prisma.$queryRaw<PassFunnelCounts[]>`
      SELECT count(*)::int AS "passes",
        count(*) FILTER (WHERE s."places" = 0)::int AS "withoutPlaces",
        coalesce(sum(s."places"), 0)::int AS "places",
        count(*) FILTER (WHERE s."mainPlace")::int AS "mainEntryPlace",
        count(*) FILTER (WHERE s."mainIn")::int AS "mainEntryIn",
        count(*) FILTER (WHERE s."activityPlace")::int AS "activityPlace",
        count(*) FILTER (WHERE s."activityIn")::int AS "activityIn",
        count(*) FILTER (WHERE s."mainIn" AND s."activityIn")::int AS "mainEntryAndActivityIn"
      FROM (
        SELECT p."id",
          count(r."id") FILTER (WHERE r."status" = 'CONFIRMED') AS "places",
          coalesce(bool_or(e."groupRole" = 'MAIN_ENTRY' AND r."status" = 'CONFIRMED'), false) AS "mainPlace",
          coalesce(bool_or(e."groupRole" = 'MAIN_ENTRY' AND r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL), false) AS "mainIn",
          coalesce(bool_or(e."groupRole" = 'ACTIVITY' AND r."status" = 'CONFIRMED'), false) AS "activityPlace",
          coalesce(bool_or(e."groupRole" = 'ACTIVITY' AND r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL), false) AS "activityIn"
        FROM "Pass" p
        LEFT JOIN "RSVP" r ON r."passId" = p."id" AND r."eventId" = ANY(${countedIds}::text[])
        LEFT JOIN "Event" e ON e."id" = r."eventId"
        WHERE p."eventGroupId" = ${group.id}
        GROUP BY p."id"
      ) s`,
  ]);

  const countsById = new Map(eventCounts.map((row) => [row.eventId, row]));
  const holdersById = new Map(holders.map((row) => [row.eventId, row.holders]));
  return {
    timeZone,
    events: members.map((event) => {
      const row = countsById.get(event.id);
      return {
        id: event.id,
        title: event.title,
        status: event.status,
        role: event.groupRole,
        capacity: event.capacity,
        confirmed: row?.confirmed ?? 0,
        waitlisted: row?.waitlisted ?? 0,
        pending: row?.pending ?? 0,
        checkedIn: row?.checkedIn ?? 0,
        walkIns: row?.walkIns ?? 0,
        preBookedCheckedIn: row?.preBookedCheckedIn ?? 0,
        mainEntryHolders: holdersById.get(event.id) ?? 0,
      };
    }),
    passes: passRows[0] ?? { passes: 0, children: 0, minors: 0, age0to4: 0, age5to9: 0, age10to14: 0, age15to17: 0, age18plus: 0, childAgeUnknown: 0 },
    bookingSizes: sizeRows,
    bookingDays: bookingDayRows.reverse(),
    checkInDays: checkInDayRows.reverse(),
    funnel: funnelRows[0] ?? { passes: 0, withoutPlaces: 0, places: 0, mainEntryPlace: 0, mainEntryIn: 0, activityPlace: 0, activityIn: 0, mainEntryAndActivityIn: 0 },
    personalDataRemovedAt: group.personalDataRemovedAt,
  };
});
