import "server-only";

import { cache } from "react";
import { EventGroupRole, EventStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  COMPARISON_DAYS,
  USUAL_MAX_EVENTS,
  USUAL_MIN_EVENTS,
  usualOf,
  type ComparisonDay,
  type ComparisonPool,
  type EventBenchmark,
  type UsualBenchmark,
} from "@/components/event-dashboard/analytics/benchmarks";

/*
 * "Compared with your other events" on the event Analytics tab. The event
 * was already resolved inside `organisationId` and the caller holds
 * `canViewAnalytics`. Every query is scoped by the organisation, reads at
 * most 10 other events, and returns counts and titles of the organisation's
 * own events only: never names, emails or answers.
 *
 * Comparable events are the organisation's finished, counted (published or
 * hidden) events that started before this one and had registrations. The
 * pool is the first with at least three events of: the same event group,
 * events sharing a tag, all events (group activities left out unless this
 * event is one). Registrations are current ones (a cancelled sign-up is
 * deleted), without crew and door walk-ins.
 */

export type EventComparison = {
  pool: ComparisonPool;
  current: EventBenchmark;
  previous: EventBenchmark | null;
  usual: UsualBenchmark | null;
  /** Whole days before the start used for "at this point"; null once the event started. */
  daysOut: number | null;
};

type ComparisonEvent = { id: string; startDateTime: Date; eventGroupId: string | null; groupRole: EventGroupRole | null; tags: string[] };

type Row = {
  eventId: string;
  registrations: number;
  going: number;
  checkedIn: number;
  d30: number;
  d14: number;
  d7: number;
  d1: number;
  d0: number;
  samePoint: number;
};

const DAY_COLUMN: Record<ComparisonDay, keyof Row> = { 30: "d30", 14: "d14", 7: "d7", 1: "d1", 0: "d0" };

async function candidates(organisationId: string, event: ComparisonEvent, now: Date, extra: Prisma.EventWhereInput) {
  return prisma.event.findMany({
    where: {
      organisationId,
      id: { not: event.id },
      status: { in: [EventStatus.PUBLISHED, EventStatus.HIDDEN] },
      endDateTime: { lte: now },
      startDateTime: { lt: event.startDateTime },
      rsvps: { some: { isCrew: false, isWalkIn: false } },
      ...extra,
    },
    orderBy: [{ startDateTime: "desc" }, { id: "desc" }],
    take: USUAL_MAX_EVENTS,
    select: { id: true, title: true, startDateTime: true },
  });
}

export const loadEventComparison = cache(async (organisationId: string, event: ComparisonEvent, now: Date): Promise<EventComparison | null> => {
  // Activities are small parts of a group; keep them out unless this event is one.
  const roleFilter: Prisma.EventWhereInput = event.groupRole === EventGroupRole.ACTIVITY ? {} : { OR: [{ groupRole: null }, { groupRole: EventGroupRole.MAIN_ENTRY }] };
  const [group, tagged, all] = await Promise.all([
    event.eventGroupId ? candidates(organisationId, event, now, { eventGroupId: event.eventGroupId }) : null,
    event.tags.length > 0 ? candidates(organisationId, event, now, { tags: { hasSome: event.tags }, ...roleFilter }) : null,
    candidates(organisationId, event, now, roleFilter),
  ]);
  let pool: ComparisonPool = { kind: "all" };
  let chosen = all;
  if (group && group.length >= USUAL_MIN_EVENTS) {
    pool = { kind: "group" };
    chosen = group;
  } else if (tagged && tagged.length >= USUAL_MIN_EVENTS) {
    // Name the tag most of the pool shares with this event.
    const shared = await prisma.event.findMany({ where: { id: { in: tagged.map((row) => row.id) }, organisationId }, select: { tags: true } });
    const tag = event.tags.map((name) => ({ name, uses: shared.filter((row) => row.tags.includes(name)).length })).sort((a, b) => b.uses - a.uses)[0]!.name;
    pool = { kind: "tag", tag };
    chosen = tagged;
  }
  if (chosen.length === 0) return null;

  const started = now.getTime() >= event.startDateTime.getTime();
  // "At this point": the same time before the start as this event is now.
  const offsetSeconds = started ? 0 : (event.startDateTime.getTime() - now.getTime()) / 1000;
  const ids = [event.id, ...chosen.map((row) => row.id)];
  const [rows, feedback] = await Promise.all([
    prisma.$queryRaw<Row[]>`
      SELECT r."eventId",
        COUNT(*)::int AS "registrations",
        COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED')::int AS "going",
        COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED' AND r."checkedInAt" IS NOT NULL)::int AS "checkedIn",
        COUNT(*) FILTER (WHERE r."createdAt" <= e."startDateTime" - INTERVAL '30 days')::int AS "d30",
        COUNT(*) FILTER (WHERE r."createdAt" <= e."startDateTime" - INTERVAL '14 days')::int AS "d14",
        COUNT(*) FILTER (WHERE r."createdAt" <= e."startDateTime" - INTERVAL '7 days')::int AS "d7",
        COUNT(*) FILTER (WHERE r."createdAt" <= e."startDateTime" - INTERVAL '1 day')::int AS "d1",
        COUNT(*) FILTER (WHERE r."createdAt" <= e."startDateTime")::int AS "d0",
        COUNT(*) FILTER (WHERE r."createdAt" <= e."startDateTime" - make_interval(secs => ${offsetSeconds}::float8))::int AS "samePoint"
      FROM "RSVP" r
      JOIN "Event" e ON e."id" = r."eventId"
      WHERE r."eventId" = ANY(${ids}) AND e."organisationId" = ${organisationId} AND NOT r."isCrew" AND NOT r."isWalkIn"
      GROUP BY r."eventId"
    `,
    prisma.$queryRaw<Array<{ eventId: string; count: number }>>`
      SELECT f."eventId", COUNT(*)::int AS "count"
      FROM "EventFeedbackResponse" fr
      JOIN "EventFeedbackForm" f ON f."id" = fr."formId"
      JOIN "Event" e ON e."id" = f."eventId"
      WHERE f."eventId" = ANY(${ids}) AND e."organisationId" = ${organisationId}
      GROUP BY f."eventId"
    `,
  ]);
  const byId = new Map(rows.map((row) => [row.eventId, row]));
  const feedbackById = new Map(feedback.map((row) => [row.eventId, row.count]));

  const benchmark = (id: string, title: string, start: Date, isCurrent: boolean): EventBenchmark => {
    const row = byId.get(id);
    const value = (key: keyof Row) => (row ? Number(row[key]) : 0);
    const atDays = Object.fromEntries(
      COMPARISON_DAYS.map((day) => {
        // The current event's later points are still ahead.
        const ahead = isCurrent && start.getTime() - day * 86_400_000 > now.getTime();
        return [day, ahead ? null : value(DAY_COLUMN[day])];
      }),
    ) as Record<ComparisonDay, number | null>;
    return {
      id,
      title,
      start,
      registrations: value("registrations"),
      going: value("going"),
      checkedIn: value("checkedIn"),
      feedback: feedbackById.get(id) ?? 0,
      atDays,
      atSamePoint: started ? null : isCurrent ? value("registrations") : value("samePoint"),
    };
  };

  const others = chosen.map((row) => benchmark(row.id, row.title, row.startDateTime, false));
  return {
    pool,
    current: benchmark(event.id, "This event", event.startDateTime, true),
    previous: others[0] ?? null,
    usual: usualOf(others),
    daysOut: started ? null : Math.max(0, Math.ceil((event.startDateTime.getTime() - now.getTime()) / 86_400_000)),
  };
});
