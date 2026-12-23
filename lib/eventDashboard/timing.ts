import "server-only";

import { cache } from "react";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { dayIndexFromIso, type DayCount } from "@/components/event-dashboard/analytics/metrics";
import type { HeatmapCount, LeadDayCount } from "@/components/event-dashboard/analytics/timing";

/*
 * Registration timing for the event Analytics tab ("When people sign up")
 * and the series page. The event or series was already resolved inside its
 * organisation and the caller holds `canViewAnalytics` (series:
 * `canManageRegistrations`). Everything is counted in PostgreSQL, so a large
 * event never ships one row per registration into Node, and only counts
 * leave this module.
 *
 * Local days and hours use the event's time zone from the database, bound as
 * a parameter (never interpolated). `createdAt` is a UTC wall-clock
 * timestamp(3), so `AT TIME ZONE 'UTC'` reads it as UTC before converting it
 * to the event's zone, whatever the session TimeZone.
 *
 * Registrations are the ones still on the event: a cancelled sign-up is
 * deleted (docs/FEATURES.md), so these are "current registrations".
 */

/** Zones PostgreSQL knows, checked once per process; an unknown one falls back to UTC instead of failing the tab. */
const knownZones = new Map<string, Promise<boolean>>();

export async function sqlTimeZone(timeZone: string): Promise<string> {
  if (timeZone === "UTC") return timeZone;
  let known = knownZones.get(timeZone);
  if (!known) {
    if (knownZones.size >= 256) knownZones.clear();
    known = prisma
      .$queryRaw<Array<{ known: boolean }>>`SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE "name" = ${timeZone}) AS "known"`
      .then((rows) => rows[0]?.known === true)
      .catch(() => false);
    knownZones.set(timeZone, known);
  }
  return (await known) ? timeZone : "UTC";
}

/** Sign-up acts: crew tickets, door walk-ins and children registered with a parent (the parent's sign-up) are left out. */
const SIGN_UP_ACTS = Prisma.sql`NOT r."isCrew" AND NOT r."isWalkIn" AND r."attendeeKey" NOT LIKE 'child:%'`;

/**
 * Every registration of the event counted per local day up to `until`, the
 * input of the "When people signed up" timeline. Same audience as before
 * (every current registration, any status).
 */
export const loadSignupDays = cache(async (eventId: string, until: Date, timeZone: string): Promise<DayCount[]> => {
  const zone = await sqlTimeZone(timeZone);
  const rows = await prisma.$queryRaw<Array<{ day: string; count: number; first: number }>>`
    SELECT to_char(((r."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date, 'YYYY-MM-DD') AS "day",
      COUNT(*)::int AS "count",
      (EXTRACT(EPOCH FROM MIN(r."createdAt")) * 1000)::float8 AS "first"
    FROM "RSVP" r
    WHERE r."eventId" = ${eventId} AND r."createdAt" <= ${sqlUtcTimestamp(until)}
    GROUP BY 1
  `;
  return rows.map((row) => ({ day: dayIndexFromIso(row.day), count: row.count, first: Math.round(row.first) }));
});

/** Sign-ups per weekday (ISO, 1 = Monday) and hour in the event's time zone: at most 168 rows. */
export const loadSignupHeatmap = cache(async (eventId: string, timeZone: string): Promise<HeatmapCount[]> => {
  const zone = await sqlTimeZone(timeZone);
  return prisma.$queryRaw<HeatmapCount[]>`
    SELECT EXTRACT(ISODOW FROM local."at")::int AS "weekday", EXTRACT(HOUR FROM local."at")::int AS "hour", COUNT(*)::int AS "count"
    FROM "RSVP" r
    CROSS JOIN LATERAL (SELECT (r."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${zone} AS "at") local
    WHERE r."eventId" = ${eventId} AND ${SIGN_UP_ACTS}
    GROUP BY 1, 2
  `;
});

export type LeadTimeCounts = { days: LeadDayCount[]; medianDays: number | null };

/**
 * How many whole days before `start` people signed up (late sign-ups count
 * as 0), capped at 31, with going and checked-in counts per day for turnout,
 * plus the exact median in days. At most 32 rows.
 */
export const loadLeadTime = cache(async (eventId: string, start: Date): Promise<LeadTimeCounts> => {
  const rows = await prisma.$queryRaw<Array<LeadDayCount & { medianDays: number | null }>>`
    WITH lead AS (
      SELECT GREATEST(0, EXTRACT(EPOCH FROM ${sqlUtcTimestamp(start)} - r."createdAt")::float8) / 86400 AS "days", r."status", r."checkedInAt"
      FROM "RSVP" r
      WHERE r."eventId" = ${eventId} AND ${SIGN_UP_ACTS}
    )
    SELECT LEAST(FLOOR(lead."days"), 31)::int AS "day",
      COUNT(*)::int AS "count",
      COUNT(*) FILTER (WHERE lead."status" = 'CONFIRMED')::int AS "going",
      COUNT(*) FILTER (WHERE lead."status" = 'CONFIRMED' AND lead."checkedInAt" IS NOT NULL)::int AS "checkedIn",
      (SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY all_lead."days") FROM lead all_lead)::float8 AS "medianDays"
    FROM lead
    GROUP BY 1
  `;
  return {
    days: rows.map(({ day, count, going, checkedIn }) => ({ day, count, going, checkedIn })),
    medianDays: rows[0]?.medianDays == null ? null : Number(rows[0].medianDays),
  };
});

export type SignupPace = {
  /** Confirmed, non-crew registrations created in the last seven days (rolling 7 × 24 hours). */
  lastWeek: number;
  /** Distinct local days in that window with at least one of them. */
  activeDays: number;
};

/** The recent pace of confirmed places, the input of the fill forecast. */
export const loadSignupPace = cache(async (eventId: string, now: Date, timeZone: string): Promise<SignupPace> => {
  const zone = await sqlTimeZone(timeZone);
  const since = new Date(now.getTime() - 7 * 86_400_000);
  const [row] = await prisma.$queryRaw<SignupPace[]>`
    SELECT COUNT(*)::int AS "lastWeek",
      COUNT(DISTINCT ((r."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date)::int AS "activeDays"
    FROM "RSVP" r
    WHERE r."eventId" = ${eventId} AND r."status" = 'CONFIRMED' AND NOT r."isCrew"
      AND r."createdAt" > ${sqlUtcTimestamp(since)} AND r."createdAt" <= ${sqlUtcTimestamp(now)}
  `;
  return { lastWeek: row?.lastWeek ?? 0, activeDays: row?.activeDays ?? 0 };
});

/**
 * Median sign-up lead time in days per series date (crew, walk-ins and
 * children left out). `instanceIds` must already belong to the series; the
 * series id is checked again in the query.
 */
export async function loadSeriesLeadTimes(seriesId: string, instanceIds: string[]): Promise<Map<string, number>> {
  if (instanceIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<{ instanceId: string; medianDays: number }>>`
    SELECT i."id" AS "instanceId",
      PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY GREATEST(0, EXTRACT(EPOCH FROM i."startDateTime" - r."createdAt")::float8) / 86400)::float8 AS "medianDays"
    FROM "RSVP" r
    JOIN "EventInstance" i ON i."id" = r."eventInstanceId"
    WHERE i."eventSeriesId" = ${seriesId} AND i."id" = ANY(${instanceIds}) AND ${SIGN_UP_ACTS}
    GROUP BY i."id"
  `;
  return new Map(rows.map((row) => [row.instanceId, Number(row.medianDays)]));
}
