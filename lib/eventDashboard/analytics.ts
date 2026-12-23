import "server-only";

import { cache } from "react";
import { RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { checkInDayFromDbDate, eventCheckInDays, type CheckInDayEvent } from "@/lib/checkInDays";
import { calculateReportTeamMetrics, type ReportTeamMetrics } from "@/lib/eventReport";
import { loadSeriesLeadTimes } from "@/lib/eventDashboard/timing";
import {
  foldCheckInSources,
  summariseChoiceCounts,
  type AttendanceOutcome,
  type CheckInSourceCounts,
  type ChoiceSummary,
  type OccurrenceStats,
  type QuarterCount,
} from "@/components/event-dashboard/analytics/metrics";

/*
 * Loaders for the deeper sections of the event Analytics tab and the series
 * page's "How each date went". The event or series has already been resolved
 * inside its organisation; callers must hold `canViewAnalytics` (series:
 * `canManageRegistrations`). Everything leaves this module as counts and
 * times: no names, emails, ticket tokens or typed answers.
 */

/**
 * When confirmed guests were checked in at entry (their earliest day on
 * per-day events), counted per quarter hour in the database so a large event
 * never loads one row per guest. `arrivalWindowsFromQuarters` builds the
 * windows exactly as from the raw times.
 */
export const loadArrivalQuarters = cache(async (eventId: string): Promise<QuarterCount[]> => {
  // checkedInAt is a UTC wall-clock timestamp(3): its epoch is read as UTC whatever the session TimeZone.
  const rows = await prisma.$queryRaw<Array<{ quarter: number; count: number; first: number; last: number }>>`
    SELECT FLOOR(EXTRACT(EPOCH FROM r."checkedInAt") / 900)::int AS "quarter",
      COUNT(*)::int AS "count",
      (EXTRACT(EPOCH FROM MIN(r."checkedInAt")) * 1000)::float8 AS "first",
      (EXTRACT(EPOCH FROM MAX(r."checkedInAt")) * 1000)::float8 AS "last"
    FROM "RSVP" r
    WHERE r."eventId" = ${eventId} AND r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL
    GROUP BY 1
  `;
  return rows.map((row) => ({ quarter: row.quarter, count: row.count, first: Math.round(row.first), last: Math.round(row.last) }));
});

/**
 * How confirmed, checked-in guests got in: the source of each one's latest
 * CHECKED_IN history row, counted in the database.
 */
export const loadCheckInSources = cache(async (eventId: string): Promise<CheckInSourceCounts> => {
  const rows = await prisma.$queryRaw<Array<{ source: string | null; count: number }>>`
    SELECT latest."source", COUNT(*)::int AS "count"
    FROM "RSVP" r
    LEFT JOIN LATERAL (
      SELECT ce."source" FROM "CheckInEvent" ce
      WHERE ce."rsvpId" = r."id" AND ce."action" = 'CHECKED_IN'
      ORDER BY ce."occurredAt" DESC
      LIMIT 1
    ) latest ON TRUE
    WHERE r."eventId" = ${eventId} AND r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL
    GROUP BY latest."source"
  `;
  return foldCheckInSources(rows);
});

export type DayCheckInCount = { date: string; number: number; label: string; checkedIn: number };

/** Confirmed guests checked in on each day of an event with per-day check-in (docs/DAILY_CHECK_IN.md). */
export const loadDayCheckIns = cache(async (event: CheckInDayEvent & { id: string }): Promise<DayCheckInCount[]> => {
  const groups = await prisma.rsvpDayCheckIn.groupBy({
    by: ["day"],
    where: { eventId: event.id, rsvp: { status: RsvpStatus.CONFIRMED } },
    _count: { _all: true },
  });
  const counts = new Map(groups.map((group) => [checkInDayFromDbDate(group.day), group._count._all]));
  return eventCheckInDays(event).map((day) => ({ date: day.date, number: day.number, label: day.label, checkedIn: counts.get(day.date) ?? 0 }));
});

/**
 * How many confirmed guests came back on more than one day. A count only:
 * the guests themselves stay on the Check-in tab.
 */
export const loadReturningGuests = cache(async (eventId: string): Promise<number> => {
  const [row] = await prisma.$queryRaw<Array<{ count: number }>>`
    SELECT COUNT(*)::int AS "count" FROM (
      SELECT d."rsvpId" FROM "RsvpDayCheckIn" d
      JOIN "RSVP" r ON r."id" = d."rsvpId"
      WHERE d."eventId" = ${eventId} AND r."status" = 'CONFIRMED'
      GROUP BY d."rsvpId"
      HAVING COUNT(*) > 1
    ) returning_guests
  `;
  return row?.count ?? 0;
});

/** Choice questions from the registration form, counted over confirmed guests (the same audience as the PDF report). */
export const loadRegistrationChoiceSummary = cache(async (eventId: string): Promise<ChoiceSummary[]> => {
  const form = await prisma.eventRegistrationForm.findUnique({
    where: { eventId },
    select: { fields: { where: { type: { in: ["SELECT", "RADIO", "MULTI_SELECT", "CHECKBOX"] } }, orderBy: { sortOrder: "asc" }, select: { id: true, label: true, type: true, options: true } } },
  });
  const fields = form?.fields ?? [];
  if (fields.length === 0) return [];
  const fieldIds = fields.map((field) => field.id);
  const audience = { eventId, status: RsvpStatus.CONFIRMED };
  const [values, answered] = await Promise.all([
    prisma.rsvpAnswer.groupBy({
      by: ["fieldId", "valueText", "valueBool"],
      where: { fieldId: { in: fieldIds }, rsvp: audience },
      _count: { _all: true },
    }),
    prisma.$queryRaw<Array<{ fieldId: string; count: number }>>`
      SELECT a."fieldId", COUNT(DISTINCT a."rsvpId")::int AS "count"
      FROM "RsvpAnswer" a
      JOIN "RSVP" r ON r."id" = a."rsvpId"
      WHERE a."fieldId" = ANY(${fieldIds}) AND r."eventId" = ${eventId} AND r."status" = 'CONFIRMED'
        AND (a."valueBool" IS NOT NULL OR btrim(COALESCE(a."valueText", '')) <> '')
      GROUP BY a."fieldId"
    `,
  ]);
  return summariseChoiceCounts(
    fields,
    values.map((row) => ({ fieldId: row.fieldId, valueText: row.valueText, valueBool: row.valueBool, count: row._count._all })),
    new Map(answered.map((row) => [row.fieldId, row.count])),
  );
});

/**
 * "Are you still coming?" replies set against the door. Null until someone
 * was asked. "No reply" covers still-confirmed guests, as on the Emails card.
 * One grouped query; the reply time runs from the latest question or
 * reminder (`sentAt`) to the reply, so a reply before a later reminder is
 * left out of the median.
 */
export const loadAttendanceOutcome = cache(async (eventId: string): Promise<AttendanceOutcome | null> => {
  const [row] = await prisma.$queryRaw<Array<Omit<AttendanceOutcome, "medianReplyMinutes"> & { medianReplyMinutes: number | null }>>`
    SELECT
      COUNT(*) FILTER (WHERE a."response" = 'ATTENDING')::int AS "coming",
      COUNT(*) FILTER (WHERE a."response" = 'NOT_ATTENDING')::int AS "notComing",
      COUNT(*) FILTER (WHERE a."response" IS NULL AND r."status" = 'CONFIRMED')::int AS "noReply",
      COUNT(*) FILTER (WHERE a."response" = 'ATTENDING' AND r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL)::int AS "comingCheckedIn",
      COUNT(*) FILTER (WHERE a."response" IS NULL AND r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL)::int AS "noReplyCheckedIn",
      COUNT(*) FILTER (WHERE a."response" = 'NOT_ATTENDING' AND r."checkedInAt" IS NOT NULL)::int AS "notComingCheckedIn",
      (PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM a."respondedAt" - a."sentAt") / 60)
        FILTER (WHERE a."response" IS NOT NULL AND a."respondedAt" IS NOT NULL AND a."respondedAt" >= a."sentAt"))::float8 AS "medianReplyMinutes"
    FROM "AttendanceCheck" a
    JOIN "RSVP" r ON r."id" = a."rsvpId"
    WHERE a."eventId" = ${eventId}
  `;
  if (!row || row.coming + row.notComing + row.noReply === 0) return null;
  return { ...row, medianReplyMinutes: row.medianReplyMinutes == null ? null : Number(row.medianReplyMinutes) };
});

/** Team and solo counts for TEAM events (docs/TEAMS.md). Never team names or members. */
export const loadTeamMetrics = cache(async (eventId: string): Promise<ReportTeamMetrics> => {
  const rows = await prisma.rSVP.findMany({ where: { eventId, isCrew: false }, select: { status: true, teamId: true } });
  return calculateReportTeamMetrics(rows);
});

/** The latest finished dates of a series, then the next upcoming ones. */
const FINISHED_DATES = 12;
const UPCOMING_DATES = 3;

/** Going, waitlist and check-in counts per series date, newest finished first, then upcoming. */
export const loadSeriesOccurrenceStats = cache(async (seriesId: string, now: Date): Promise<{ finished: OccurrenceStats[]; upcoming: OccurrenceStats[] }> => {
  const [finished, upcoming] = await Promise.all([
    prisma.eventInstance.findMany({ where: { eventSeriesId: seriesId, endDateTime: { lte: now } }, orderBy: { startDateTime: "desc" }, take: FINISHED_DATES, select: { id: true, startDateTime: true } }),
    prisma.eventInstance.findMany({ where: { eventSeriesId: seriesId, endDateTime: { gt: now } }, orderBy: { startDateTime: "asc" }, take: UPCOMING_DATES, select: { id: true, startDateTime: true } }),
  ]);
  const ids = [...finished, ...upcoming].map((instance) => instance.id);
  if (ids.length === 0) return { finished: [], upcoming: [] };
  const [byStatus, checkedIn, leadTimes] = await Promise.all([
    prisma.rSVP.groupBy({ by: ["eventInstanceId", "status"], where: { eventInstanceId: { in: ids }, status: { in: [RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED] } }, _count: { _all: true } }),
    prisma.rSVP.groupBy({ by: ["eventInstanceId"], where: { eventInstanceId: { in: ids }, status: RsvpStatus.CONFIRMED, checkedInAt: { not: null } }, _count: { _all: true } }),
    loadSeriesLeadTimes(seriesId, ids),
  ]);
  const count = (id: string, status: RsvpStatus) => byStatus.find((row) => row.eventInstanceId === id && row.status === status)?._count._all ?? 0;
  const checked = new Map(checkedIn.map((row) => [row.eventInstanceId, row._count._all]));
  const stats = (instance: { id: string; startDateTime: Date }): OccurrenceStats => ({
    id: instance.id,
    start: instance.startDateTime,
    going: count(instance.id, RsvpStatus.CONFIRMED),
    waitlisted: count(instance.id, RsvpStatus.WAITLISTED),
    checkedIn: checked.get(instance.id) ?? 0,
    medianLeadDays: leadTimes.get(instance.id) ?? null,
  });
  return { finished: finished.map(stats), upcoming: upcoming.map(stats) };
});
