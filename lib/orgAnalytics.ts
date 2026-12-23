import "server-only";

import { EventStatus, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { repeatAttendance, type OrgEventRow, type RepeatAttendance } from "@/lib/orgAnalyticsMetrics";

/*
 * Organisation analytics read model (docs/FEATURES.md, "Organisation
 * analytics"). The caller has already resolved the organisation and checked
 * that the viewer is one of its owners or admins; every query here is scoped
 * by that `organisationId`. Only counts leave this module: no names, emails,
 * ticket tokens or answers.
 */

/** Events that really ran or are running: drafts and cancelled events are left out. */
const COUNTED_STATUSES = [EventStatus.PUBLISHED, EventStatus.HIDDEN];

/** At most this many events and this many series dates are read for one window, newest first. */
export const ORG_ANALYTICS_MAX_ROWS = 2000;

export type OrgAnalyticsData = {
  rows: OrgEventRow[];
  /** True when the window held more events or series dates than were read. */
  truncated: boolean;
};

export async function loadOrgAnalyticsRows(organisationId: string, window: { from: Date | null; to: Date }): Promise<OrgAnalyticsData> {
  const startDateTime = { ...(window.from ? { gte: window.from } : {}), lte: window.to };
  const [events, instances] = await Promise.all([
    prisma.event.findMany({
      where: { organisationId, status: { in: COUNTED_STATUSES }, startDateTime },
      orderBy: [{ startDateTime: "desc" }, { id: "asc" }],
      take: ORG_ANALYTICS_MAX_ROWS + 1,
      select: { id: true, title: true, startDateTime: true, endDateTime: true, timezone: true, capacity: true, feedbackForm: { select: { id: true } } },
    }),
    prisma.eventInstance.findMany({
      where: { series: { organisationId, status: { in: COUNTED_STATUSES } }, startDateTime },
      orderBy: [{ startDateTime: "desc" }, { id: "asc" }],
      take: ORG_ANALYTICS_MAX_ROWS + 1,
      select: { id: true, startDateTime: true, endDateTime: true, series: { select: { title: true, timezone: true, capacity: true } } },
    }),
  ]);
  const truncated = events.length > ORG_ANALYTICS_MAX_ROWS || instances.length > ORG_ANALYTICS_MAX_ROWS;
  const eventList = events.slice(0, ORG_ANALYTICS_MAX_ROWS);
  const instanceList = instances.slice(0, ORG_ANALYTICS_MAX_ROWS);
  const eventIds = eventList.map((event) => event.id);
  const instanceIds = instanceList.map((instance) => instance.id);
  const formIds = eventList.flatMap((event) => (event.feedbackForm ? [event.feedbackForm.id] : []));

  const [eventStatus, eventCheckedIn, eventCrew, feedback, instanceStatus, instanceCheckedIn] = await Promise.all([
    eventIds.length ? prisma.rSVP.groupBy({ by: ["eventId", "status"], where: { eventId: { in: eventIds } }, _count: { _all: true } }) : [],
    eventIds.length ? prisma.rSVP.groupBy({ by: ["eventId"], where: { eventId: { in: eventIds }, status: RsvpStatus.CONFIRMED, checkedInAt: { not: null } }, _count: { _all: true } }) : [],
    eventIds.length ? prisma.rSVP.groupBy({ by: ["eventId"], where: { eventId: { in: eventIds }, isCrew: true }, _count: { _all: true } }) : [],
    formIds.length ? prisma.eventFeedbackResponse.groupBy({ by: ["formId"], where: { formId: { in: formIds } }, _count: { _all: true } }) : [],
    instanceIds.length ? prisma.rSVP.groupBy({ by: ["eventInstanceId", "status"], where: { eventInstanceId: { in: instanceIds } }, _count: { _all: true } }) : [],
    instanceIds.length ? prisma.rSVP.groupBy({ by: ["eventInstanceId"], where: { eventInstanceId: { in: instanceIds }, status: RsvpStatus.CONFIRMED, checkedInAt: { not: null } }, _count: { _all: true } }) : [],
  ]);

  const groupBy = <T extends { status: RsvpStatus; _count: { _all: number } }>(groups: T[], key: (group: T) => string | null) => {
    const map = new Map<string, T[]>();
    for (const group of groups) {
      const id = key(group);
      if (id) map.set(id, [...(map.get(id) ?? []), group]);
    }
    return map;
  };
  const eventStatusById = groupBy(eventStatus, (group) => group.eventId);
  const instanceStatusById = groupBy(instanceStatus, (group) => group.eventInstanceId);
  const statusCounts = (groups: Array<{ status: RsvpStatus; _count: { _all: number } }> = []) => ({
    responded: groups.reduce((sum, group) => sum + group._count._all, 0),
    going: groups.find((group) => group.status === RsvpStatus.CONFIRMED)?._count._all ?? 0,
    waitlisted: groups.find((group) => group.status === RsvpStatus.WAITLISTED)?._count._all ?? 0,
  });
  const eventCheckedInById = new Map(eventCheckedIn.map((row) => [row.eventId, row._count._all]));
  const crewById = new Map(eventCrew.map((row) => [row.eventId, row._count._all]));
  const feedbackByForm = new Map(feedback.map((row) => [row.formId, row._count._all]));
  const instanceCheckedInById = new Map(instanceCheckedIn.map((row) => [row.eventInstanceId, row._count._all]));

  const rows: OrgEventRow[] = [
    ...eventList.map((event) => ({
      id: event.id,
      kind: "event" as const,
      title: event.title,
      start: event.startDateTime,
      end: event.endDateTime,
      timeZone: event.timezone,
      ...statusCounts(eventStatusById.get(event.id)),
      checkedIn: eventCheckedInById.get(event.id) ?? 0,
      crew: crewById.get(event.id) ?? 0,
      capacity: event.capacity,
      // Null without a feedback form, so it never pulls the response rate down.
      feedback: event.feedbackForm ? (feedbackByForm.get(event.feedbackForm.id) ?? 0) : null,
    })),
    ...instanceList.map((instance) => ({
      id: instance.id,
      kind: "occurrence" as const,
      title: instance.series.title,
      start: instance.startDateTime,
      end: instance.endDateTime,
      timeZone: instance.series.timezone,
      ...statusCounts(instanceStatusById.get(instance.id)),
      checkedIn: instanceCheckedInById.get(instance.id) ?? 0,
      crew: 0,
      capacity: instance.series.capacity,
      feedback: null,
    })),
  ];
  return { rows, truncated };
}

/**
 * How many people came to more than one of the given events and series
 * dates, counted in the database by registration key (account or guest
 * email). Crew tickets are left out: they are your team, not guests.
 */
export async function loadRepeatAttendance(rows: OrgEventRow[]): Promise<RepeatAttendance> {
  const eventIds = rows.filter((row) => row.kind === "event").map((row) => row.id);
  const instanceIds = rows.filter((row) => row.kind === "occurrence").map((row) => row.id);
  if (eventIds.length + instanceIds.length === 0) return repeatAttendance([], []);
  const histogram = (checkedInOnly: boolean) => prisma.$queryRaw<Array<{ events: number; people: number }>>`
    SELECT per_person."events"::int AS "events", COUNT(*)::int AS "people"
    FROM (
      SELECT r."attendeeKey", COUNT(DISTINCT COALESCE(r."eventId", r."eventInstanceId")) AS "events"
      FROM "RSVP" r
      WHERE r."status" = 'CONFIRMED' AND r."isCrew" = false
        AND (r."eventId" = ANY(${eventIds}) OR r."eventInstanceId" = ANY(${instanceIds}))
        AND (${!checkedInOnly} OR r."checkedInAt" IS NOT NULL)
      GROUP BY r."attendeeKey"
    ) per_person
    GROUP BY per_person."events"
  `;
  const [registered, attended] = await Promise.all([histogram(false), histogram(true)]);
  return repeatAttendance(registered, attended);
}
