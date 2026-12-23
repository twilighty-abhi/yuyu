/*
 * Pure helpers for organisation analytics (/dashboard/:orgSlug/analytics and
 * its CSV). Free of Prisma and React so they can be unit-tested. Every value
 * is a count or a share of counts: never a name, email or answer.
 */

const DAY_MS = 86_400_000;

export const ORG_ANALYTICS_RANGES = ["90d", "12m", "year", "all"] as const;
export type OrgAnalyticsRange = (typeof ORG_ANALYTICS_RANGES)[number];
export const DEFAULT_ORG_ANALYTICS_RANGE: OrgAnalyticsRange = "12m";

export const RANGE_LABELS: Record<OrgAnalyticsRange, string> = {
  "90d": "Last 90 days",
  "12m": "Last 12 months",
  year: "This year",
  all: "All time",
};

/** An unknown or missing `range` falls back to the default rather than failing. */
export function parseOrgAnalyticsRange(value: string | string[] | undefined): OrgAnalyticsRange {
  const raw = Array.isArray(value) ? value[0] : value;
  return (ORG_ANALYTICS_RANGES as readonly string[]).includes(raw ?? "") ? (raw as OrgAnalyticsRange) : DEFAULT_ORG_ANALYTICS_RANGE;
}

/**
 * The window of event start times a range covers, ending now (events that
 * have not started yet are left out). Calendar ranges use UTC: an
 * organisation has no time zone of its own, and its events may have several.
 */
export function orgAnalyticsWindow(range: OrgAnalyticsRange, now: Date): { from: Date | null; to: Date } {
  switch (range) {
    case "90d":
      return { from: new Date(now.getTime() - 90 * DAY_MS), to: now };
    case "12m":
      return { from: new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), now.getUTCDate())), to: now };
    case "year":
      return { from: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)), to: now };
    case "all":
      return { from: null, to: now };
  }
}

export const ORG_ANALYTICS_SORTS = ["date", "going", "turnout", "fill", "feedback"] as const;
export type OrgAnalyticsSort = (typeof ORG_ANALYTICS_SORTS)[number];

export function parseOrgAnalyticsSort(value: string | string[] | undefined): OrgAnalyticsSort {
  const raw = Array.isArray(value) ? value[0] : value;
  return (ORG_ANALYTICS_SORTS as readonly string[]).includes(raw ?? "") ? (raw as OrgAnalyticsSort) : "date";
}

/** One event, or one date of a recurring series, that started in the window. */
export type OrgEventRow = {
  id: string;
  kind: "event" | "occurrence";
  title: string;
  start: Date;
  end: Date;
  timeZone: string;
  /** Every registration, whatever its status. */
  responded: number;
  going: number;
  waitlisted: number;
  /** Confirmed guests checked in. */
  checkedIn: number;
  /** Crew tickets among `going`: they never take a place. */
  crew: number;
  capacity: number | null;
  /** Null for series dates, which have no feedback form. */
  feedback: number | null;
};

export function percentOf(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 100);
}

/** Share of going guests checked in; null until the event has ended or someone was checked in. */
export function rowTurnout(row: Pick<OrgEventRow, "going" | "checkedIn" | "end">, now: Date): number | null {
  if (row.end > now && row.checkedIn === 0) return null;
  const percent = percentOf(row.checkedIn, row.going);
  return percent == null ? null : Math.min(100, percent);
}

/** How full the event was (crew excluded), or null without a capacity. */
export function rowFill(row: Pick<OrgEventRow, "going" | "crew" | "capacity">): number | null {
  if (row.capacity == null || row.capacity <= 0) return null;
  return Math.min(100, Math.round(((row.going - row.crew) / row.capacity) * 100));
}

export type OrgTotals = {
  events: number;
  responded: number;
  going: number;
  checkedIn: number;
  /** Turnout across finished events only, so a running event does not pull it down. */
  turnout: number | null;
  /** Going but never checked in, at finished events. */
  noShows: number;
  feedback: number;
  /** Feedback responses as a share of guests checked in at events with a feedback form. */
  feedbackRate: number | null;
};

export function orgTotals(rows: OrgEventRow[], now: Date): OrgTotals {
  const finished = rows.filter((row) => row.end <= now);
  const finishedGoing = finished.reduce((sum, row) => sum + row.going, 0);
  const finishedCheckedIn = finished.reduce((sum, row) => sum + row.checkedIn, 0);
  const withFeedback = rows.filter((row) => row.feedback != null);
  const feedback = withFeedback.reduce((sum, row) => sum + (row.feedback ?? 0), 0);
  const turnout = percentOf(finishedCheckedIn, finishedGoing);
  const feedbackRate = percentOf(feedback, withFeedback.reduce((sum, row) => sum + row.checkedIn, 0));
  return {
    events: rows.length,
    responded: rows.reduce((sum, row) => sum + row.responded, 0),
    going: rows.reduce((sum, row) => sum + row.going, 0),
    checkedIn: rows.reduce((sum, row) => sum + row.checkedIn, 0),
    turnout: turnout == null ? null : Math.min(100, turnout),
    noShows: Math.max(0, finishedGoing - finishedCheckedIn),
    feedback,
    feedbackRate: feedbackRate == null ? null : Math.min(100, feedbackRate),
  };
}

export type PeriodColumn = { key: string; label: string; events: number; going: number; checkedIn: number };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Going and checked-in guests per month of the event's start (UTC), from the
 * window's first month (or the first event, for "all time") to now. Spans
 * over 24 months are grouped by year instead.
 */
export function periodColumns(rows: OrgEventRow[], window: { from: Date | null; to: Date }): { unit: "month" | "year"; columns: PeriodColumn[] } {
  const firstStart = window.from ?? (rows.length ? new Date(Math.min(...rows.map((row) => row.start.getTime()))) : window.to);
  const monthIndex = (date: Date) => date.getUTCFullYear() * 12 + date.getUTCMonth();
  const first = monthIndex(firstStart);
  const last = monthIndex(window.to);
  const unit = last - first + 1 > 24 ? "year" : "month";
  const columns: PeriodColumn[] = [];
  if (unit === "month") {
    for (let index = first; index <= last; index += 1) {
      const year = Math.floor(index / 12);
      const month = index % 12;
      columns.push({ key: `${year}-${String(month + 1).padStart(2, "0")}`, label: `${MONTHS[month]} ${String(year).slice(2)}`, events: 0, going: 0, checkedIn: 0 });
    }
  } else {
    for (let year = Math.floor(first / 12); year <= Math.floor(last / 12); year += 1) columns.push({ key: String(year), label: String(year), events: 0, going: 0, checkedIn: 0 });
  }
  const byKey = new Map(columns.map((column) => [column.key, column]));
  for (const row of rows) {
    const key = unit === "month" ? `${row.start.getUTCFullYear()}-${String(row.start.getUTCMonth() + 1).padStart(2, "0")}` : String(row.start.getUTCFullYear());
    const column = byKey.get(key);
    if (!column) continue;
    column.events += 1;
    column.going += row.going;
    column.checkedIn += row.checkedIn;
  }
  return { unit, columns };
}

/** Buckets smaller than this are shown as "fewer than 5", so a bucket never points at one or two people. */
export const SMALL_GROUP = 5;

export type RepeatBucket = { label: string; people: number | null };
export type RepeatAttendance = {
  /** Distinct people with a confirmed place at one or more of the events. */
  people: number;
  /** Of them, people with a place at two or more. */
  repeat: number;
  repeatShare: number | null;
  /** Distinct people checked in at two or more of the events. */
  cameBack: number;
  /** People by how many of the events they had a place at; a count under SMALL_GROUP is null. */
  buckets: RepeatBucket[];
};

/**
 * Repeat attendance from database counts: `registered` maps "events with a
 * place" to how many people, `attended` maps "events checked in at" the same
 * way. People are told apart by account or guest email only, so the numbers
 * are close, not exact.
 */
export function repeatAttendance(registered: Array<{ events: number; people: number }>, attended: Array<{ events: number; people: number }>): RepeatAttendance {
  const people = registered.reduce((sum, row) => sum + row.people, 0);
  const repeat = registered.filter((row) => row.events >= 2).reduce((sum, row) => sum + row.people, 0);
  const cameBack = attended.filter((row) => row.events >= 2).reduce((sum, row) => sum + row.people, 0);
  const sum = (min: number, max: number) => registered.filter((row) => row.events >= min && row.events <= max).reduce((total, row) => total + row.people, 0);
  const guard = (count: number) => (count > 0 && count < SMALL_GROUP ? null : count);
  return {
    people,
    repeat,
    repeatShare: percentOf(repeat, people),
    cameBack,
    buckets: [
      { label: "1 event", people: guard(sum(1, 1)) },
      { label: "2 events", people: guard(sum(2, 2)) },
      { label: "3–5 events", people: guard(sum(3, 5)) },
      { label: "6 or more", people: guard(sum(6, Number.MAX_SAFE_INTEGER)) },
    ],
  };
}

/** The events table order: newest first by default, otherwise the largest value first (ties newest first). */
export function sortOrgRows(rows: OrgEventRow[], sort: OrgAnalyticsSort, now: Date): OrgEventRow[] {
  const value = (row: OrgEventRow): number => {
    switch (sort) {
      case "going":
        return row.going;
      case "turnout":
        return rowTurnout(row, now) ?? -1;
      case "fill":
        return rowFill(row) ?? -1;
      case "feedback":
        return row.feedback ?? -1;
      case "date":
        return row.start.getTime();
    }
  };
  return [...rows].sort((a, b) => value(b) - value(a) || b.start.getTime() - a.start.getTime() || a.id.localeCompare(b.id));
}

export const ORG_ANALYTICS_CSV_HEADER = ["Start (UTC)", "Event", "Kind", "Registrations", "Going", "Waitlist", "Checked in", "Turnout %", "Capacity", "Full %", "Feedback responses"] as const;

const cell = (value: number | null) => (value == null ? "" : String(value));

/** One CSV row: counts only. `buildCsv` neutralises a title that looks like a formula. */
export function orgAnalyticsCsvRow(row: OrgEventRow, now: Date): string[] {
  return [
    row.start.toISOString().slice(0, 16).replace("T", " "),
    row.title,
    row.kind === "event" ? "Event" : "Series date",
    String(row.responded),
    String(row.going),
    String(row.waitlisted),
    String(row.checkedIn),
    cell(rowTurnout(row, now)),
    cell(row.capacity),
    cell(rowFill(row)),
    cell(row.feedback),
  ];
}
