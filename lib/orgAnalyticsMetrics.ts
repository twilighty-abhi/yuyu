/*
 * Pure helpers for organisation analytics (/dashboard/:orgSlug/analytics and
 * its CSV). Free of Prisma and React so they can be unit-tested. Every value
 * is a count or a share of counts: never a name, email or answer.
 */

import {
  bucketKeyForDay,
  bucketKeys,
  bucketUnitFor,
  dayInZone,
  SIZE_BANDS,
  type BucketUnit,
  type OrgAnalyticsBasis,
  type OrgAnalyticsFilters,
  type OrgAnalyticsSort,
} from "@/lib/orgAnalytics/filters";

export { ORG_ANALYTICS_SORTS, type OrgAnalyticsSort } from "@/lib/orgAnalytics/filters";

export type OrgPrivacy = "PUBLIC" | "HIDDEN_LINK" | "APPROVAL_REQUIRED" | "INVITE_ONLY";

/**
 * One event, or one date of a recurring series, in the window: started in it
 * ("events held in"), or with sign-ups or check-ins in it ("activity in").
 * Counts follow the people filters, and crew are left out of them unless the
 * crew filter includes them.
 */
export type OrgEventRow = {
  id: string;
  kind: "event" | "occurrence";
  title: string;
  start: Date;
  end: Date;
  timeZone: string;
  tags: string[];
  isOnline: boolean;
  privacy: OrgPrivacy;
  /** In an event group. */
  grouped: boolean;
  /** Team registration. */
  team: boolean;
  /** Every registration, whatever its status (for activity: made in the window). */
  responded: number;
  going: number;
  waitlisted: number;
  pending: number;
  rejected: number;
  /** Confirmed guests checked in (for activity: checked in during the window). */
  checkedIn: number;
  /** Confirmed crew tickets matching the people filters; they never take a place. */
  crew: number;
  /** Whether `going`, `responded` and `checkedIn` include crew (the crew filter). */
  goingIncludesCrew: boolean;
  capacity: number | null;
  /** Null without a feedback form (series dates never have one). */
  feedback: number | null;
};

export function percentOf(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 100);
}

/** People going without crew: the audience size used by the size filter and fill. */
export function audienceSize(row: Pick<OrgEventRow, "going" | "crew" | "goingIncludesCrew">): number {
  return Math.max(0, row.going - (row.goingIncludesCrew ? row.crew : 0));
}

/** Share of going guests checked in; null until the event has ended or someone was checked in. */
export function rowTurnout(row: Pick<OrgEventRow, "going" | "checkedIn" | "end">, now: Date): number | null {
  if (row.end > now && row.checkedIn === 0) return null;
  const percent = percentOf(row.checkedIn, row.going);
  return percent == null ? null : Math.min(100, percent);
}

/** How full the event was (crew excluded), or null without a capacity. */
export function rowFill(row: Pick<OrgEventRow, "going" | "crew" | "goingIncludesCrew" | "capacity">): number | null {
  if (row.capacity == null || row.capacity <= 0) return null;
  return Math.min(100, Math.round((audienceSize(row) / row.capacity) * 100));
}

/** Keeps rows whose audience falls in the size band, or between minPeople and maxPeople (which win over the band). */
export function filterRowsBySize<T extends Pick<OrgEventRow, "going" | "crew" | "goingIncludesCrew">>(rows: T[], filters: Pick<OrgAnalyticsFilters, "size" | "minPeople" | "maxPeople">): T[] {
  let min: number | null = null;
  let max: number | null = null;
  if (filters.minPeople != null || filters.maxPeople != null) {
    min = filters.minPeople;
    max = filters.maxPeople;
  } else if (filters.size !== "all") {
    min = SIZE_BANDS[filters.size].min;
    max = SIZE_BANDS[filters.size].max;
  } else return rows;
  return rows.filter((row) => {
    const size = audienceSize(row);
    return (min == null || size >= min) && (max == null || size <= max);
  });
}

export type OrgTotals = {
  events: number;
  responded: number;
  going: number;
  checkedIn: number;
  waitlisted: number;
  pending: number;
  rejected: number;
  /** Turnout across finished events only, so a running event does not pull it down. Null for activity. */
  turnout: number | null;
  /** Going but never checked in, at finished events. Null for activity. */
  noShows: number | null;
  feedback: number;
  /** Feedback responses as a share of guests checked in at events with a feedback form. Null for activity. */
  feedbackRate: number | null;
  /** Bases of the rates, so a comparison can tell when there is too little to compare. */
  finishedGoing: number;
  feedbackBase: number;
  /** Events that had not finished (still running or upcoming). */
  unfinished: number;
};

export function orgTotals(rows: OrgEventRow[], now: Date, basis: OrgAnalyticsBasis = "held"): OrgTotals {
  const finished = rows.filter((row) => row.end <= now);
  const finishedGoing = finished.reduce((sum, row) => sum + row.going, 0);
  const finishedCheckedIn = finished.reduce((sum, row) => sum + row.checkedIn, 0);
  const withFeedback = rows.filter((row) => row.feedback != null);
  const feedback = withFeedback.reduce((sum, row) => sum + (row.feedback ?? 0), 0);
  const feedbackBase = withFeedback.reduce((sum, row) => sum + row.checkedIn, 0);
  const turnout = percentOf(finishedCheckedIn, finishedGoing);
  const feedbackRate = percentOf(feedback, feedbackBase);
  const held = basis === "held";
  return {
    events: rows.length,
    responded: rows.reduce((sum, row) => sum + row.responded, 0),
    going: rows.reduce((sum, row) => sum + row.going, 0),
    checkedIn: rows.reduce((sum, row) => sum + row.checkedIn, 0),
    waitlisted: rows.reduce((sum, row) => sum + row.waitlisted, 0),
    pending: rows.reduce((sum, row) => sum + row.pending, 0),
    rejected: rows.reduce((sum, row) => sum + row.rejected, 0),
    turnout: held && turnout != null ? Math.min(100, turnout) : null,
    noShows: held ? Math.max(0, finishedGoing - finishedCheckedIn) : null,
    feedback,
    feedbackRate: held && feedbackRate != null ? Math.min(100, feedbackRate) : null,
    finishedGoing,
    feedbackBase,
    unfinished: rows.length - finished.length,
  };
}

/* ---------- Chart buckets ---------- */

export type PeriodColumn = {
  key: string;
  label: string;
  events: number;
  going: number;
  checkedIn: number;
  /** No-show and feedback rates of the bucket's finished events (null without enough of a base). */
  noShowRate: number | null;
  feedbackRate: number | null;
};

export type BucketPlan = { unit: BucketUnit; fromDay: string; toDay: string; keys: Array<{ key: string; label: string }> };

/** The chart buckets for a window, in its zone. For all time the first bucket holds the earliest item. */
export function bucketPlan(window: { fromDay: string | null; toDay: string }, earliest: Date | null, timeZone: string): BucketPlan {
  let fromDay = window.fromDay ?? (earliest ? dayInZone(earliest, timeZone) : window.toDay);
  if (fromDay > window.toDay) fromDay = window.toDay;
  const unit = bucketUnitFor(fromDay, window.toDay);
  return { unit, fromDay, toDay: window.toDay, keys: bucketKeys(fromDay, window.toDay, unit) };
}

/**
 * Going and checked-in guests per bucket of the event's start, in the
 * window's zone (events held in). Empty buckets are kept.
 */
export function bucketColumns(rows: OrgEventRow[], plan: BucketPlan, timeZone: string, now: Date): PeriodColumn[] {
  const columns = plan.keys.map(({ key, label }) => ({ key, label, events: 0, going: 0, checkedIn: 0, finishedGoing: 0, finishedCheckedIn: 0, feedback: 0, feedbackBase: 0 }));
  const byKey = new Map(columns.map((column) => [column.key, column]));
  for (const row of rows) {
    const column = byKey.get(bucketKeyForDay(dayInZone(row.start, timeZone), plan.unit));
    if (!column) continue;
    column.events += 1;
    column.going += row.going;
    column.checkedIn += row.checkedIn;
    if (row.end <= now) {
      column.finishedGoing += row.going;
      column.finishedCheckedIn += row.checkedIn;
    }
    if (row.feedback != null) {
      column.feedback += row.feedback;
      column.feedbackBase += row.checkedIn;
    }
  }
  return columns.map(({ finishedGoing, finishedCheckedIn, feedback, feedbackBase, ...column }) => ({
    ...column,
    noShowRate: finishedGoing >= SMALL_GROUP ? percentOf(Math.max(0, finishedGoing - finishedCheckedIn), finishedGoing) : null,
    feedbackRate: feedbackBase >= SMALL_GROUP ? Math.min(100, percentOf(feedback, feedbackBase) ?? 0) : null,
  }));
}

export type SeriesColumn = { key: string; label: string; registrations: number; going: number; checkedIn: number };

/** Adds per-day counts (`YYYY-MM-DD`, already in the chart's zone) into the plan's buckets, keeping empty ones. */
export function groupDays(plan: BucketPlan, days: Array<{ day: string; registrations: number; going: number; checkedIn: number }>): SeriesColumn[] {
  const columns = plan.keys.map(({ key, label }) => ({ key, label, registrations: 0, going: 0, checkedIn: 0 }));
  const byKey = new Map(columns.map((column) => [column.key, column]));
  for (const day of days) {
    const column = byKey.get(bucketKeyForDay(day.day, plan.unit));
    if (!column) continue;
    column.registrations += day.registrations;
    column.going += day.going;
    column.checkedIn += day.checkedIn;
  }
  return columns;
}

/* ---------- Comparison ---------- */

export type Delta = { kind: "relative" | "points"; value: number; direction: "up" | "down" | "same" };

const direction = (value: number): Delta["direction"] => (value > 0 ? "up" : value < 0 ? "down" : "same");

/** Relative change of a count; null when the previous count is under SMALL_GROUP (too little to compare). */
export function countDelta(current: number, previous: number): Delta | null {
  if (previous < SMALL_GROUP) return null;
  const value = Math.round(((current - previous) / previous) * 100);
  return { kind: "relative", value, direction: direction(value) };
}

/** Change of a rate in percentage points; null when either rate is missing or the previous base is under SMALL_GROUP. */
export function rateDelta(current: number | null, previous: number | null, previousBase: number): Delta | null {
  if (current == null || previous == null || previousBase < SMALL_GROUP) return null;
  const value = current - previous;
  return { kind: "points", value, direction: direction(value) };
}

/** "up 12 percent", "down 4 points", "no change": the words a delta carries for screen readers. */
export function deltaWords(delta: Delta): string {
  if (delta.direction === "same") return "no change";
  const amount = Math.abs(delta.value);
  return `${delta.direction} ${amount} ${delta.kind === "relative" ? "percent" : amount === 1 ? "point" : "points"}`;
}

/* ---------- Small groups ---------- */

/** Counts smaller than this are hidden, so a number never points at one or two people. */
export const SMALL_GROUP = 5;

/** A count, or null when it is 1 to 4. */
export function guardSmall(count: number): number | null {
  return count > 0 && count < SMALL_GROUP ? null : count;
}

export type MaskedCount = { value: number | null; masked: "small" | "complement" | null };

/**
 * Small-group suppression for the parts of a split whose total is known.
 * Parts of 1 to 4 are hidden. When exactly one part is hidden, the total
 * minus the others would give it away, so the smallest other non-zero part
 * is hidden too ("complement"). Shares of hidden parts are hidden as well.
 */
export function suppressSplit(parts: number[]): MaskedCount[] {
  const result: MaskedCount[] = parts.map((value) => (value > 0 && value < SMALL_GROUP ? { value: null, masked: "small" } : { value, masked: null }));
  const hidden = result.filter((part) => part.masked).length;
  if (hidden === 1) {
    let smallest = -1;
    result.forEach((part, index) => {
      if (part.masked || part.value == null || part.value === 0) return;
      if (smallest === -1 || part.value < result[smallest]!.value!) smallest = index;
    });
    if (smallest !== -1) result[smallest] = { value: null, masked: "complement" };
  }
  return result;
}

/* ---------- Repeat attendance ---------- */

export type RepeatBucket = { label: string; people: number | null; masked: MaskedCount["masked"] };
export type RepeatAttendance = {
  /** Distinct people with a confirmed place at one or more of the events. */
  people: number;
  /** Of them, people with a place at two or more. */
  repeat: number;
  repeatShare: number | null;
  /** Distinct people checked in at two or more of the events. */
  cameBack: number;
  /** People by how many of the events they had a place at; small groups hidden (see suppressSplit). */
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
  const labels = ["1 event", "2 events", "3–5 events", "6 or more"];
  const masked = suppressSplit([sum(1, 1), sum(2, 2), sum(3, 5), sum(6, Number.MAX_SAFE_INTEGER)]);
  return {
    people,
    repeat,
    repeatShare: percentOf(repeat, people),
    cameBack,
    buckets: masked.map((part, index) => ({ label: labels[index]!, people: part.value, masked: part.masked })),
  };
}

/* ---------- Events table ---------- */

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
