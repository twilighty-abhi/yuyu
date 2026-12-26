import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { isValidTimeZone } from "@/lib/timeZone";
import { seriesExcluded, type OrgAnalyticsBasis, type OrgAnalyticsFilters } from "@/lib/orgAnalytics/filters";
import { filterRowsBySize, repeatAttendance, type OrgEventRow, type OrgPrivacy, type RepeatAttendance } from "@/lib/orgAnalyticsMetrics";

/*
 * Organisation analytics read model (docs/FEATURES.md, "Organisation
 * analytics"). The caller has already resolved the organisation and checked
 * that the viewer is one of its owners or admins; every statement here is
 * scoped by that `organisationId` through "Event" or "EventSeries". Only
 * counts leave this module: no names, emails, ticket tokens or answers, and
 * registration keys stay inside SQL.
 *
 * Shape of a load: one statement for the events (and one for series dates)
 * matching the period and event filters, capped at ORG_ANALYTICS_MAX_ROWS
 * each; one aggregate pass over their registrations (people filters applied
 * in SQL); one for feedback. The size filter then runs over those rows, and
 * every follow-up card (repeat attendance, audience, timing) receives the
 * surviving ids, so every card agrees. A tab runs only its own statements,
 * inside one REPEATABLE READ snapshot with a statement timeout.
 */

/** Events that really ran or are running: drafts and cancelled events are left out. */
const COUNTED = Prisma.sql`('PUBLISHED', 'HIDDEN')`;

/** At most this many events and this many series dates are read for one window, newest first. */
export const ORG_ANALYTICS_MAX_ROWS = 2000;
/** Above this many distinct people, new vs returning is not split (choose a shorter period). */
export const ORG_ANALYTICS_MAX_PEOPLE = 50_000;
/** Per-statement ceiling for analytics reads, so one heavy filter cannot hold a connection. */
export const ORG_ANALYTICS_STATEMENT_TIMEOUT_MS = 8000;

type Db = Prisma.TransactionClient;

/** A read that ran past the statement timeout; the page shows "choose a shorter period". */
export class OrgAnalyticsTimeoutError extends Error {
  constructor() {
    super("Organisation analytics read timed out");
    this.name = "OrgAnalyticsTimeoutError";
  }
}

function isStatementTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const meta = (error as { meta?: { code?: unknown } }).meta;
  return meta?.code === "57014" || /57014|statement timeout/i.test(error.message);
}

/**
 * Runs analytics reads in one REPEATABLE READ snapshot (every card counts the
 * same moment) with a statement timeout. A timeout becomes
 * OrgAnalyticsTimeoutError.
 */
export async function withAnalyticsSnapshot<T>(read: (db: Db) => Promise<T>, options: { statementTimeoutMs?: number } = {}): Promise<T> {
  const timeout = Math.max(1, Math.floor(options.statementTimeoutMs ?? ORG_ANALYTICS_STATEMENT_TIMEOUT_MS));
  try {
    return await prisma.$transaction(
      async (tx) => {
        // set_config(..., true) is SET LOCAL: it ends with this transaction.
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(timeout)}, true)`;
        return read(tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: timeout * 4 + 5000 },
    );
  } catch (error) {
    if (isStatementTimeout(error)) throw new OrgAnalyticsTimeoutError();
    throw error;
  }
}

/* ---------- Context: default zone, tag and group options ---------- */

const knownZones = new Map<string, boolean>();

/**
 * Whether PostgreSQL knows a zone that Intl accepted (their zone lists can
 * differ). Asked once per zone per process, outside any transaction.
 */
export async function databaseKnowsTimeZone(timeZone: string): Promise<boolean> {
  if (!isValidTimeZone(timeZone)) return false;
  const known = knownZones.get(timeZone);
  if (known != null) return known;
  let ok = true;
  try {
    await prisma.$queryRaw`SELECT (now() AT TIME ZONE ${timeZone}) AS "at"`;
  } catch {
    ok = false;
  }
  if (knownZones.size > 512) knownZones.clear();
  knownZones.set(timeZone, ok);
  return ok;
}

/**
 * The organisation's default zone: the most common zone among its counted
 * events and series, so its dates read the way the organisers think of
 * them. UTC when it has none, or none that both Intl and PostgreSQL know.
 */
export async function loadOrgDefaultTimeZone(organisationId: string): Promise<string> {
  const zones = await prisma.$queryRaw<Array<{ tz: string }>>`
    SELECT z."tz" FROM (
      SELECT e."timezone" AS "tz" FROM "Event" e WHERE e."organisationId" = ${organisationId} AND e."status" IN ${COUNTED}
      UNION ALL
      SELECT s."timezone" AS "tz" FROM "EventSeries" s WHERE s."organisationId" = ${organisationId} AND s."status" IN ${COUNTED}
    ) z
    GROUP BY z."tz"
    ORDER BY COUNT(*) DESC, z."tz" ASC
    LIMIT 3
  `;
  for (const { tz } of zones) {
    if (await databaseKnowsTimeZone(tz)) return tz;
  }
  return "UTC";
}

/** The organisation's most used event tags, for the tag filter (at most 50). */
export async function loadOrgTagOptions(organisationId: string): Promise<Array<{ tag: string; events: number }>> {
  return prisma.$queryRaw<Array<{ tag: string; events: number }>>`
    SELECT t."tag", COUNT(*)::int AS "events"
    FROM "Event" e CROSS JOIN LATERAL unnest(e."tags") AS t("tag")
    WHERE e."organisationId" = ${organisationId} AND e."status" IN ${COUNTED}
    GROUP BY t."tag"
    ORDER BY COUNT(*) DESC, t."tag" ASC
    LIMIT 50
  `;
}

/** The organisation's event groups, newest first (at most 50), for the group filter. */
export async function loadOrgGroupOptions(organisationId: string): Promise<Array<{ id: string; title: string }>> {
  return prisma.eventGroup.findMany({ where: { organisationId }, orderBy: [{ startDateTime: "desc" }, { id: "asc" }], take: 50, select: { id: true, title: true } });
}

/**
 * A group filter only narrows to the organisation's own group: an unknown id,
 * or another organisation's, is dropped silently (never an oracle).
 */
export async function resolveGroupFilter<T extends Pick<OrgAnalyticsFilters, "groupId">>(organisationId: string, filters: T): Promise<T> {
  if (!filters.groupId) return filters;
  const group = await prisma.eventGroup.findFirst({ where: { id: filters.groupId, organisationId }, select: { id: true } });
  return group ? filters : { ...filters, groupId: null };
}

/* ---------- SQL fragments ---------- */

const PRIVACY_VALUES: Record<Exclude<OrgAnalyticsFilters["privacy"], "all">, string> = {
  public: "PUBLIC",
  link: "HIDDEN_LINK",
  approval: "APPROVAL_REQUIRED",
  invite: "INVITE_ONLY",
};

export type OrgAnalyticsRange = { from: Date | null; toExclusive: Date };

function eventWhere(organisationId: string, filters: OrgAnalyticsFilters): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`e."organisationId" = ${organisationId}`, Prisma.sql`e."status" IN ${COUNTED}`];
  if (filters.kind === "series") parts.push(Prisma.sql`FALSE`);
  if (filters.kind === "single") parts.push(Prisma.sql`e."eventGroupId" IS NULL`);
  if (filters.kind === "grouped") parts.push(Prisma.sql`e."eventGroupId" IS NOT NULL`);
  if (filters.tags.length) parts.push(Prisma.sql`e."tags" && ${filters.tags}::text[]`);
  if (filters.format !== "all") parts.push(Prisma.sql`e."isOnline" = ${filters.format === "online"}`);
  if (filters.privacy !== "all") parts.push(Prisma.sql`e."privacyType"::text = ${PRIVACY_VALUES[filters.privacy]}`);
  if (filters.groupId) parts.push(Prisma.sql`e."eventGroupId" = ${filters.groupId}`);
  if (filters.reg !== "all") parts.push(Prisma.sql`e."registrationMode"::text = ${filters.reg === "team" ? "TEAM" : "INDIVIDUAL"}`);
  return Prisma.join(parts, " AND ");
}

function seriesWhere(organisationId: string, filters: OrgAnalyticsFilters): Prisma.Sql | null {
  // Series have no tags, format, team mode or group: those filters leave them out.
  if (seriesExcluded(filters)) return null;
  const parts: Prisma.Sql[] = [Prisma.sql`s."organisationId" = ${organisationId}`, Prisma.sql`s."status" IN ${COUNTED}`];
  if (filters.privacy !== "all") parts.push(Prisma.sql`s."privacyType"::text = ${PRIVACY_VALUES[filters.privacy]}`);
  return Prisma.join(parts, " AND ");
}

function between(column: Prisma.Sql, range: OrgAnalyticsRange): Prisma.Sql {
  const upper = Prisma.sql`${column} < ${sqlUtcTimestamp(range.toExclusive)}`;
  return range.from ? Prisma.sql`(${column} >= ${sqlUtcTimestamp(range.from)} AND ${upper})` : upper;
}

/**
 * Everything that decides which registrations count, built once per load
 * and shared by every aggregate so the cards agree.
 */
export type OrgScope = {
  organisationId: string;
  basis: OrgAnalyticsBasis;
  range: OrgAnalyticsRange;
  people: OrgAnalyticsFilters["people"];
  cohort: OrgAnalyticsFilters["cohort"];
  crew: OrgAnalyticsFilters["crew"];
  timeZone: string;
};

export function buildScope(organisationId: string, filters: OrgAnalyticsFilters, range: OrgAnalyticsRange): OrgScope {
  return {
    organisationId,
    basis: filters.basis,
    range,
    people: filters.people,
    // New vs returning needs a start to compare with; all time has none.
    cohort: range.from ? filters.cohort : "all",
    crew: filters.crew,
    timeZone: filters.tz,
  };
}

/**
 * True when someone (by registration key) had a confirmed, non-crew place in
 * this organisation before the window: at an event that started before it
 * (events held in), or made before it (activity in). Joined through the
 * organisation, so a person's history elsewhere never makes them returning.
 */
function hadPriorPlace(scope: OrgScope, key: Prisma.Sql): Prisma.Sql {
  const from = sqlUtcTimestamp(scope.range.from);
  const eventBefore = scope.basis === "held" ? Prisma.sql`pe."startDateTime" < ${from}` : Prisma.sql`p."createdAt" < ${from}`;
  const instanceBefore = scope.basis === "held" ? Prisma.sql`pi."startDateTime" < ${from}` : Prisma.sql`p."createdAt" < ${from}`;
  return Prisma.sql`(
    EXISTS (
      SELECT 1 FROM "RSVP" p JOIN "Event" pe ON pe."id" = p."eventId"
      WHERE p."attendeeKey" = ${key} AND pe."organisationId" = ${scope.organisationId} AND pe."status" IN ${COUNTED}
        AND p."status" = 'CONFIRMED' AND p."isCrew" = false AND ${eventBefore}
    ) OR EXISTS (
      SELECT 1 FROM "RSVP" p JOIN "EventInstance" pi ON pi."id" = p."eventInstanceId" JOIN "EventSeries" ps ON ps."id" = pi."eventSeriesId"
      WHERE p."attendeeKey" = ${key} AND ps."organisationId" = ${scope.organisationId} AND ps."status" IN ${COUNTED}
        AND p."status" = 'CONFIRMED' AND p."isCrew" = false AND ${instanceBefore}
    )
  )`;
}

const PERSON_KEY = Prisma.sql`(r."attendeeKey" LIKE 'user:%' OR r."attendeeKey" LIKE 'guest:%')`;

/** The people and cohort filters on registration alias `r` (crew handled separately). */
function peopleSql(scope: OrgScope): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  switch (scope.people) {
    case "accounts":
      parts.push(Prisma.sql`r."attendeeKey" LIKE 'user:%'`);
      break;
    case "guests":
      parts.push(Prisma.sql`r."attendeeKey" LIKE 'guest:%'`);
      break;
    case "passes":
      parts.push(Prisma.sql`r."attendeeKey" LIKE 'pass:%'`);
      break;
    case "children":
      parts.push(Prisma.sql`r."attendeeKey" LIKE 'child:%'`);
      break;
    case "walkins":
      parts.push(Prisma.sql`r."isWalkIn" = true`);
      break;
    case "all":
      break;
  }
  if (scope.cohort !== "all") {
    // Passes and children are per booking or per child, not per person: left out.
    parts.push(PERSON_KEY);
    const prior = hadPriorPlace(scope, Prisma.sql`r."attendeeKey"`);
    parts.push(scope.cohort === "returning" ? prior : Prisma.sql`NOT ${prior}`);
  }
  return parts.length ? Prisma.join(parts, " AND ") : Prisma.sql`TRUE`;
}

function crewOk(scope: OrgScope): Prisma.Sql {
  return scope.crew === "include" ? Prisma.sql`TRUE` : Prisma.sql`r."isCrew" = false`;
}

function createdIn(scope: OrgScope): Prisma.Sql {
  return scope.basis === "activity" ? between(Prisma.sql`r."createdAt"`, scope.range) : Prisma.sql`TRUE`;
}

function checkedInIn(scope: OrgScope): Prisma.Sql {
  return scope.basis === "activity" ? between(Prisma.sql`r."checkedInAt"`, scope.range) : Prisma.sql`r."checkedInAt" IS NOT NULL`;
}

export type RowIds = { eventIds: string[]; instanceIds: string[] };

export function rowIds(rows: OrgEventRow[]): RowIds {
  return { eventIds: rows.filter((row) => row.kind === "event").map((row) => row.id), instanceIds: rows.filter((row) => row.kind === "occurrence").map((row) => row.id) };
}

const isEmpty = (ids: RowIds) => ids.eventIds.length + ids.instanceIds.length === 0;

/** Registrations of the given rows (alias `r`). */
function rowsSql(ids: RowIds): Prisma.Sql {
  if (ids.eventIds.length && ids.instanceIds.length) return Prisma.sql`(r."eventId" = ANY(${ids.eventIds}) OR r."eventInstanceId" = ANY(${ids.instanceIds}))`;
  if (ids.eventIds.length) return Prisma.sql`r."eventId" = ANY(${ids.eventIds})`;
  return Prisma.sql`r."eventInstanceId" = ANY(${ids.instanceIds})`;
}

/* ---------- Rows (M1) ---------- */

export type OrgAnalyticsData = {
  rows: OrgEventRow[];
  /** True when the window held more events or series dates than were read. */
  truncated: boolean;
  /** True when event filters left series dates out. */
  seriesLeftOut: boolean;
};

type EventRecord = { id: string; title: string; start: Date; end: Date; timeZone: string; capacity: number | null; tags: string[]; isOnline: boolean; privacy: OrgPrivacy; grouped: boolean; team: boolean; hasForm: boolean };
type InstanceRecord = Pick<EventRecord, "id" | "title" | "start" | "end" | "timeZone" | "capacity" | "privacy">;
type CountRecord = { id: string; responded: number; going: number; waitlisted: number; pending: number; rejected: number; checkedIn: number; crew: number };

/**
 * The events and series dates matching the filters, with their counts.
 * "Events held in": started in the range. "Activity in": any start, with a
 * matching registration made or checked in during the range. Size filters
 * are applied last, over the counted rows.
 */
export async function loadOrgAnalyticsRows(db: Db, organisationId: string, filters: OrgAnalyticsFilters, range: OrgAnalyticsRange): Promise<OrgAnalyticsData> {
  const scope = buildScope(organisationId, filters, range);
  const people = Prisma.sql`${peopleSql(scope)} AND ${crewOk(scope)}`;
  // Activity: a matching registration made, or checked in, during the range.
  const activityAt = (column: Prisma.Sql, id: Prisma.Sql) => Prisma.sql`(
    EXISTS (SELECT 1 FROM "RSVP" r WHERE r.${column} = ${id} AND ${between(Prisma.sql`r."createdAt"`, range)} AND ${people})
    OR EXISTS (SELECT 1 FROM "RSVP" r WHERE r.${column} = ${id} AND r."status" = 'CONFIRMED' AND ${between(Prisma.sql`r."checkedInAt"`, range)} AND ${people})
  )`;
  const held = filters.basis === "held";
  const eventWindow = held ? between(Prisma.sql`e."startDateTime"`, range) : activityAt(Prisma.raw(`"eventId"`), Prisma.sql`e."id"`);
  const series = seriesWhere(organisationId, filters);
  const instanceWindow = held ? between(Prisma.sql`i."startDateTime"`, range) : activityAt(Prisma.raw(`"eventInstanceId"`), Prisma.sql`i."id"`);

  const events = await db.$queryRaw<EventRecord[]>`
    SELECT e."id", e."title", e."startDateTime" AS "start", e."endDateTime" AS "end", e."timezone" AS "timeZone", e."capacity",
      e."tags", e."isOnline", e."privacyType"::text AS "privacy", (e."eventGroupId" IS NOT NULL) AS "grouped",
      (e."registrationMode"::text = 'TEAM') AS "team", EXISTS (SELECT 1 FROM "EventFeedbackForm" f WHERE f."eventId" = e."id") AS "hasForm"
    FROM "Event" e
    WHERE ${eventWhere(organisationId, filters)} AND ${eventWindow}
    ORDER BY e."startDateTime" DESC, e."id" ASC
    LIMIT ${ORG_ANALYTICS_MAX_ROWS + 1}
  `;
  const instances = series
    ? await db.$queryRaw<InstanceRecord[]>`
        SELECT i."id", s."title", i."startDateTime" AS "start", i."endDateTime" AS "end", s."timezone" AS "timeZone", s."capacity", s."privacyType"::text AS "privacy"
        FROM "EventInstance" i JOIN "EventSeries" s ON s."id" = i."eventSeriesId"
        WHERE ${series} AND ${instanceWindow}
        ORDER BY i."startDateTime" DESC, i."id" ASC
        LIMIT ${ORG_ANALYTICS_MAX_ROWS + 1}
      `
    : [];

  const truncated = events.length > ORG_ANALYTICS_MAX_ROWS || instances.length > ORG_ANALYTICS_MAX_ROWS;
  const eventList = events.slice(0, ORG_ANALYTICS_MAX_ROWS);
  const instanceList = instances.slice(0, ORG_ANALYTICS_MAX_ROWS);
  const ids: RowIds = { eventIds: eventList.map((event) => event.id), instanceIds: instanceList.map((instance) => instance.id) };

  const counts = isEmpty(ids) ? [] : await loadRowCounts(db, scope, ids);
  const formIds = eventList.filter((event) => event.hasForm).map((event) => event.id);
  const feedback = formIds.length ? await loadFeedbackCounts(db, scope, formIds) : new Map<string, number>();
  const countsById = new Map(counts.map((row) => [row.id, row]));
  const countsFor = (id: string) => {
    const found = countsById.get(id);
    return {
      responded: found?.responded ?? 0,
      going: found?.going ?? 0,
      waitlisted: found?.waitlisted ?? 0,
      pending: found?.pending ?? 0,
      rejected: found?.rejected ?? 0,
      checkedIn: found?.checkedIn ?? 0,
      crew: found?.crew ?? 0,
    };
  };
  const goingIncludesCrew = filters.crew === "include";

  const rows: OrgEventRow[] = [
    ...eventList.map((event) => ({
      id: event.id,
      kind: "event" as const,
      title: event.title,
      start: event.start,
      end: event.end,
      timeZone: event.timeZone,
      tags: event.tags,
      isOnline: event.isOnline,
      privacy: event.privacy,
      grouped: event.grouped,
      team: event.team,
      ...countsFor(event.id),
      goingIncludesCrew,
      capacity: event.capacity,
      // Null without a feedback form, so it never pulls the response rate down.
      feedback: event.hasForm ? (feedback.get(event.id) ?? 0) : null,
    })),
    ...instanceList.map((instance) => ({
      id: instance.id,
      kind: "occurrence" as const,
      title: instance.title,
      start: instance.start,
      end: instance.end,
      timeZone: instance.timeZone,
      tags: [],
      isOnline: false,
      privacy: instance.privacy,
      grouped: false,
      team: false,
      ...countsFor(instance.id),
      goingIncludesCrew,
      capacity: instance.capacity,
      feedback: null,
    })),
  ];
  return { rows: filterRowsBySize(rows, filters), truncated, seriesLeftOut: series == null && filters.kind !== "series" };
}

/** One pass over the rows' registrations: every status count, check-ins and crew. */
async function loadRowCounts(db: Db, scope: OrgScope, ids: RowIds): Promise<CountRecord[]> {
  const counted = Prisma.sql`${crewOk(scope)} AND ${createdIn(scope)}`;
  const columns = Prisma.sql`
    COUNT(*) FILTER (WHERE ${counted})::int AS "responded",
    COUNT(*) FILTER (WHERE ${counted} AND r."status" = 'CONFIRMED')::int AS "going",
    COUNT(*) FILTER (WHERE ${counted} AND r."status" = 'WAITLISTED')::int AS "waitlisted",
    COUNT(*) FILTER (WHERE ${counted} AND r."status" = 'PENDING_APPROVAL')::int AS "pending",
    COUNT(*) FILTER (WHERE ${counted} AND r."status" = 'REJECTED')::int AS "rejected",
    COUNT(*) FILTER (WHERE ${crewOk(scope)} AND r."status" = 'CONFIRMED' AND ${checkedInIn(scope)})::int AS "checkedIn",
    COUNT(*) FILTER (WHERE r."isCrew" = true AND r."status" = 'CONFIRMED' AND ${createdIn(scope)})::int AS "crew"
  `;
  const activity = scope.basis === "activity" ? Prisma.sql`AND (${createdIn(scope)} OR (r."status" = 'CONFIRMED' AND ${checkedInIn(scope)}))` : Prisma.empty;
  const people = peopleSql(scope);
  const parts: Prisma.Sql[] = [];
  if (ids.eventIds.length) parts.push(Prisma.sql`SELECT r."eventId" AS "id", ${columns} FROM "RSVP" r WHERE r."eventId" = ANY(${ids.eventIds}) AND ${people} ${activity} GROUP BY r."eventId"`);
  if (ids.instanceIds.length) parts.push(Prisma.sql`SELECT r."eventInstanceId" AS "id", ${columns} FROM "RSVP" r WHERE r."eventInstanceId" = ANY(${ids.instanceIds}) AND ${people} ${activity} GROUP BY r."eventInstanceId"`);
  return db.$queryRaw<CountRecord[]>(Prisma.join(parts, " UNION ALL "));
}

/**
 * Feedback responses per event. With every person counted, anonymous
 * responses count too (crew responses are left out unless crew are
 * included); with a people filter only responses linked to a matching
 * registration count. For activity, only responses submitted in the range.
 */
async function loadFeedbackCounts(db: Db, scope: OrgScope, eventIds: string[]): Promise<Map<string, number>> {
  const everyone = scope.people === "all" && scope.cohort === "all";
  const who = everyone
    ? scope.crew === "include"
      ? Prisma.sql`TRUE`
      : Prisma.sql`NOT EXISTS (SELECT 1 FROM "RSVP" r WHERE r."id" = x."rsvpId" AND r."isCrew" = true)`
    : Prisma.sql`EXISTS (SELECT 1 FROM "RSVP" r WHERE r."id" = x."rsvpId" AND ${peopleSql(scope)} AND ${crewOk(scope)})`;
  const when = scope.basis === "activity" ? between(Prisma.sql`x."submittedAt"`, scope.range) : Prisma.sql`TRUE`;
  const rows = await db.$queryRaw<Array<{ eventId: string; feedback: number }>>`
    SELECT f."eventId", COUNT(*)::int AS "feedback"
    FROM "EventFeedbackResponse" x JOIN "EventFeedbackForm" f ON f."id" = x."formId"
    WHERE f."eventId" = ANY(${eventIds}) AND ${when} AND ${who}
    GROUP BY f."eventId"
  `;
  return new Map(rows.map((row) => [row.eventId, row.feedback]));
}

/**
 * The organisation's events matching the event filters, whatever their date
 * (page visits for "activity in"). Capped like the rows, newest first.
 */
export async function loadOrgFilteredEventIds(db: Db, organisationId: string, filters: OrgAnalyticsFilters): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT e."id" FROM "Event" e WHERE ${eventWhere(organisationId, filters)}
    ORDER BY e."startDateTime" DESC, e."id" ASC
    LIMIT ${ORG_ANALYTICS_MAX_ROWS}
  `;
  return rows.map((row) => row.id);
}

/* ---------- Repeat attendance ---------- */

/**
 * How many people came to more than one of the given events and series
 * dates, counted in the database by registration key (account or guest
 * email). Crew tickets are always left out: they are your team, not guests.
 * For activity, only registrations made (or check-ins) in the range.
 */
export async function loadRepeatAttendance(db: Db, scope: OrgScope, rows: OrgEventRow[]): Promise<RepeatAttendance> {
  const ids = rowIds(rows);
  if (isEmpty(ids)) return repeatAttendance([], []);
  const histogram = (checkedInOnly: boolean) => db.$queryRaw<Array<{ events: number; people: number }>>`
    SELECT per_person."events"::int AS "events", COUNT(*)::int AS "people"
    FROM (
      SELECT r."attendeeKey", COUNT(DISTINCT COALESCE(r."eventId", r."eventInstanceId")) AS "events"
      FROM "RSVP" r
      WHERE r."status" = 'CONFIRMED' AND r."isCrew" = false AND ${rowsSql(ids)} AND ${peopleSql(scope)}
        AND ${checkedInOnly ? checkedInIn(scope) : createdIn(scope)}
      GROUP BY r."attendeeKey"
    ) per_person
    GROUP BY per_person."events"
  `;
  const registered = await histogram(false);
  const attended = await histogram(true);
  return repeatAttendance(registered, attended);
}

/* ---------- Audience (M6, M7, M14) ---------- */

export type AudienceMix = { accounts: number; guests: number; passes: number; children: number; walkins: number; sponsorStaff: number; speakers: number; crew: number };

/**
 * Confirmed places by kind of registration. Walk-ins (always passes) are
 * counted as walk-ins only; sponsor staff passes (`sponsor:` keys,
 * lib/sponsorStaff.ts) and speaker tickets (`speaker:` keys,
 * docs/SPEAKER_PORTAL.md) have their own buckets, so the mix adds up to the
 * confirmed total.
 */
export async function loadAudienceMix(db: Db, scope: OrgScope, rows: OrgEventRow[]): Promise<AudienceMix> {
  const mix: AudienceMix = { accounts: 0, guests: 0, passes: 0, children: 0, walkins: 0, sponsorStaff: 0, speakers: 0, crew: 0 };
  const ids = rowIds(rows);
  if (isEmpty(ids)) return mix;
  const groups = await db.$queryRaw<Array<{ kind: string; walkIn: boolean; crew: boolean; count: number }>>`
    SELECT split_part(r."attendeeKey", ':', 1) AS "kind", r."isWalkIn" AS "walkIn", r."isCrew" AS "crew", COUNT(*)::int AS "count"
    FROM "RSVP" r
    WHERE r."status" = 'CONFIRMED' AND ${rowsSql(ids)} AND ${peopleSql(scope)} AND ${crewOk(scope)} AND ${createdIn(scope)}
    GROUP BY 1, 2, 3
  `;
  for (const group of groups) {
    if (group.crew) mix.crew += group.count;
    else if (group.walkIn) mix.walkins += group.count;
    else if (group.kind === "user") mix.accounts += group.count;
    else if (group.kind === "guest") mix.guests += group.count;
    else if (group.kind === "pass") mix.passes += group.count;
    else if (group.kind === "child") mix.children += group.count;
    else if (group.kind === "sponsor") mix.sponsorStaff += group.count;
    else if (group.kind === "speaker") mix.speakers += group.count;
  }
  return mix;
}

export type NewVsReturning = { people: number; newPeople: number; returning: number; tooMany: boolean } | null;

/**
 * Distinct people (accounts and guest emails; never passes or children)
 * with a confirmed place, split by whether they had a confirmed place in
 * this organisation before the window. Null for all time (nothing before).
 */
export async function loadNewVsReturning(db: Db, scope: OrgScope, rows: OrgEventRow[]): Promise<NewVsReturning> {
  if (!scope.range.from) return null;
  const ids = rowIds(rows);
  if (isEmpty(ids)) return { people: 0, newPeople: 0, returning: 0, tooMany: false };
  const [result] = await db.$queryRaw<Array<{ people: number; returning: number }>>`
    WITH k AS (
      SELECT DISTINCT r."attendeeKey" AS "key"
      FROM "RSVP" r
      WHERE r."status" = 'CONFIRMED' AND r."isCrew" = false AND ${PERSON_KEY} AND ${rowsSql(ids)} AND ${peopleSql(scope)} AND ${createdIn(scope)}
      LIMIT ${ORG_ANALYTICS_MAX_PEOPLE + 1}
    )
    SELECT COUNT(*)::int AS "people", COUNT(*) FILTER (WHERE ${hadPriorPlace(scope, Prisma.sql`k."key"`)})::int AS "returning"
    FROM k
  `;
  const people = result?.people ?? 0;
  if (people > ORG_ANALYTICS_MAX_PEOPLE) return { people, newPeople: 0, returning: 0, tooMany: true };
  const returning = result?.returning ?? 0;
  return { people, newPeople: people - returning, returning, tooMany: false };
}

export type AttendanceAnswers = { asked: number; attending: number; notAttending: number; noReply: number } | null;

/** Organiser-sent attendance confirmations at the rows' events: asked, and how people answered. */
export async function loadAttendanceAnswers(db: Db, scope: OrgScope, rows: OrgEventRow[]): Promise<AttendanceAnswers> {
  const eventIds = rowIds(rows).eventIds;
  if (eventIds.length === 0) return null;
  const when = scope.basis === "activity" ? between(Prisma.sql`a."sentAt"`, scope.range) : Prisma.sql`TRUE`;
  const groups = await db.$queryRaw<Array<{ response: string | null; count: number }>>`
    SELECT a."response"::text AS "response", COUNT(*)::int AS "count"
    FROM "AttendanceCheck" a JOIN "RSVP" r ON r."id" = a."rsvpId"
    WHERE a."eventId" = ANY(${eventIds}) AND ${when} AND ${peopleSql(scope)} AND ${crewOk(scope)}
    GROUP BY 1
  `;
  const asked = groups.reduce((sum, group) => sum + group.count, 0);
  if (asked === 0) return null;
  const attending = groups.find((group) => group.response === "ATTENDING")?.count ?? 0;
  const notAttending = groups.find((group) => group.response === "NOT_ATTENDING")?.count ?? 0;
  return { asked, attending, notAttending, noReply: asked - attending - notAttending };
}

/* ---------- Timing (M3, M4, M5) ---------- */

export type DailyActivity = { day: string; registrations: number; going: number; checkedIn: number };

/**
 * Registrations made, confirmed places made, and check-ins per calendar day
 * in the scope's zone. Days, not buckets: the caller groups them, so the
 * chart can start at the first sign-up for events held in the period.
 */
export async function loadDailyActivity(db: Db, scope: OrgScope, rows: OrgEventRow[]): Promise<DailyActivity[]> {
  const ids = rowIds(rows);
  if (isEmpty(ids)) return [];
  const tz = scope.timeZone;
  const where = Prisma.sql`${rowsSql(ids)} AND ${peopleSql(scope)} AND ${crewOk(scope)}`;
  const days = await db.$queryRaw<Array<{ day: Date; registrations: number; going: number; checkedIn: number }>>`
    SELECT d."day", SUM(d."registrations")::int AS "registrations", SUM(d."going")::int AS "going", SUM(d."checkedIn")::int AS "checkedIn"
    FROM (
      SELECT date_trunc('day', (r."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}) AS "day", COUNT(*) AS "registrations",
        COUNT(*) FILTER (WHERE r."status" = 'CONFIRMED') AS "going", 0 AS "checkedIn"
      FROM "RSVP" r WHERE ${where} AND ${createdIn(scope)}
      GROUP BY 1
      UNION ALL
      SELECT date_trunc('day', (r."checkedInAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}) AS "day", 0, 0, COUNT(*)
      FROM "RSVP" r WHERE ${where} AND r."status" = 'CONFIRMED' AND ${checkedInIn(scope)}
      GROUP BY 1
    ) d
    GROUP BY d."day"
    ORDER BY d."day"
  `;
  return days.map((row) => ({ day: row.day.toISOString().slice(0, 10), registrations: row.registrations, going: row.going, checkedIn: row.checkedIn }));
}

export type HeatmapCell = { weekday: number; hour: number; count: number };

/** Registrations by weekday (1 = Monday) and hour they were made, in the scope's zone. At most 168 cells. */
export async function loadSignupHeatmap(db: Db, scope: OrgScope, rows: OrgEventRow[]): Promise<HeatmapCell[]> {
  const ids = rowIds(rows);
  if (isEmpty(ids)) return [];
  const local = Prisma.sql`((r."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${scope.timeZone})`;
  return db.$queryRaw<HeatmapCell[]>`
    SELECT EXTRACT(ISODOW FROM ${local})::int AS "weekday", EXTRACT(HOUR FROM ${local})::int AS "hour", COUNT(*)::int AS "count"
    FROM "RSVP" r
    WHERE ${rowsSql(ids)} AND ${peopleSql(scope)} AND ${crewOk(scope)} AND ${createdIn(scope)}
    GROUP BY 1, 2
  `;
}

export const LEAD_TIME_BUCKETS = ["After it started", "Less than a day", "1–2 days", "3–7 days", "8–14 days", "15–30 days", "More than 30 days"] as const;
export type LeadTime = { counts: number[]; median: number | null; total: number };

/** How long before the start people took a confirmed place (crew left out), in buckets, with the median in seconds. */
export async function loadLeadTime(db: Db, scope: OrgScope, rows: OrgEventRow[]): Promise<LeadTime> {
  const ids = rowIds(rows);
  const empty = { counts: LEAD_TIME_BUCKETS.map(() => 0), median: null, total: 0 };
  if (isEmpty(ids)) return empty;
  const where = Prisma.sql`r."status" = 'CONFIRMED' AND r."isCrew" = false AND ${peopleSql(scope)} AND ${createdIn(scope)}`;
  const parts: Prisma.Sql[] = [];
  if (ids.eventIds.length) parts.push(Prisma.sql`SELECT EXTRACT(EPOCH FROM (e."startDateTime" - r."createdAt"))::float8 AS "s" FROM "RSVP" r JOIN "Event" e ON e."id" = r."eventId" WHERE r."eventId" = ANY(${ids.eventIds}) AND ${where}`);
  if (ids.instanceIds.length) parts.push(Prisma.sql`SELECT EXTRACT(EPOCH FROM (i."startDateTime" - r."createdAt"))::float8 AS "s" FROM "RSVP" r JOIN "EventInstance" i ON i."id" = r."eventInstanceId" WHERE r."eventInstanceId" = ANY(${ids.instanceIds}) AND ${where}`);
  const day = 86_400;
  const [result] = await db.$queryRaw<Array<Record<string, number | null>>>`
    WITH l AS (${Prisma.join(parts, " UNION ALL ")})
    SELECT
      COUNT(*) FILTER (WHERE l."s" < 0)::int AS "b0",
      COUNT(*) FILTER (WHERE l."s" >= 0 AND l."s" < ${day})::int AS "b1",
      COUNT(*) FILTER (WHERE l."s" >= ${day} AND l."s" < ${3 * day})::int AS "b2",
      COUNT(*) FILTER (WHERE l."s" >= ${3 * day} AND l."s" < ${8 * day})::int AS "b3",
      COUNT(*) FILTER (WHERE l."s" >= ${8 * day} AND l."s" < ${15 * day})::int AS "b4",
      COUNT(*) FILTER (WHERE l."s" >= ${15 * day} AND l."s" < ${31 * day})::int AS "b5",
      COUNT(*) FILTER (WHERE l."s" >= ${31 * day})::int AS "b6",
      (percentile_cont(0.5) WITHIN GROUP (ORDER BY l."s"))::float8 AS "median"
    FROM l
  `;
  if (!result) return empty;
  const counts = LEAD_TIME_BUCKETS.map((_, index) => Number(result[`b${index}`] ?? 0));
  const total = counts.reduce((sum, count) => sum + count, 0);
  return { counts, median: total ? Number(result.median) : null, total };
}
