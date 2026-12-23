/**
 * Pure helpers for "Compared with your other events" on the event Analytics
 * tab: medians over the organisation's recent finished events, deltas and
 * plain wording. Free of Prisma and React; the loader is
 * lib/eventDashboard/benchmarks.ts.
 */
import { percentOf } from "./metrics";

/** Registrations are compared at these numbers of days before the start (0 = by the start). */
export const COMPARISON_DAYS = [30, 14, 7, 1, 0] as const;
export type ComparisonDay = (typeof COMPARISON_DAYS)[number];

/** The usual needs at least this many finished events, else only the previous event is shown. */
export const USUAL_MIN_EVENTS = 3;
/** How many recent finished events the usual is taken over. */
export const USUAL_MAX_EVENTS = 10;

/** One event's counts. Registrations are current ones (cancelled sign-ups are deleted), without crew and walk-ins. */
export type EventBenchmark = {
  id: string;
  title: string;
  start: Date;
  /** Current registrations, any status. */
  registrations: number;
  going: number;
  checkedIn: number;
  feedback: number;
  /** Registrations made by N days before the start; null while that point is still ahead. */
  atDays: Record<ComparisonDay, number | null>;
  /** Registrations made by the same time before the start as the current event is now; null when not compared. */
  atSamePoint: number | null;
};

export type UsualBenchmark = {
  events: number;
  registrations: number;
  going: number;
  turnout: number | null;
  feedbackRate: number | null;
  atDays: Record<ComparisonDay, number | null>;
  atSamePoint: number | null;
};

/** The middle value (mean of the middle two for an even count); null for an empty list. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Checked in as a whole percentage of going. */
export function turnoutOf(event: Pick<EventBenchmark, "going" | "checkedIn">): number | null {
  return event.checkedIn > event.going ? null : percentOf(event.checkedIn, event.going);
}

/** Feedback responses as a whole percentage of people checked in (anyone with the link can answer, so it can pass 100). */
export function feedbackRateOf(event: Pick<EventBenchmark, "checkedIn" | "feedback">): number | null {
  return percentOf(event.feedback, event.checkedIn);
}

function medianOf(events: EventBenchmark[], pick: (event: EventBenchmark) => number | null): number | null {
  const values = events.map(pick).filter((value): value is number => value != null);
  const value = median(values);
  return value == null ? null : Math.round(value);
}

/** The median of each number over the comparable events; null with fewer than three. */
export function usualOf(events: EventBenchmark[]): UsualBenchmark | null {
  if (events.length < USUAL_MIN_EVENTS) return null;
  const atDays = Object.fromEntries(COMPARISON_DAYS.map((day) => [day, medianOf(events, (event) => event.atDays[day])])) as Record<ComparisonDay, number | null>;
  return {
    events: events.length,
    registrations: medianOf(events, (event) => event.registrations)!,
    going: medianOf(events, (event) => event.going)!,
    turnout: medianOf(events, turnoutOf),
    feedbackRate: medianOf(events, feedbackRateOf),
    atDays,
    atSamePoint: medianOf(events, (event) => event.atSamePoint),
  };
}

/** Change from `reference` to `current` as a whole percentage; null when the reference is 0 or missing. */
export function percentChange(current: number | null, reference: number | null): number | null {
  if (current == null || reference == null || reference <= 0) return null;
  return Math.round(((current - reference) / reference) * 100);
}

/**
 * "12% ahead of", "8% behind", "level with". Within ±2% reads as level.
 * Null when there is nothing to compare.
 */
export function compareWords(current: number | null, reference: number | null): string | null {
  const change = percentChange(current, reference);
  if (change == null) return null;
  if (Math.abs(change) <= 2) return "level with";
  return `${Math.abs(change)}% ${change > 0 ? "ahead of" : "behind"}`;
}

/** Percentage-point difference wording for rates: "6 points above", "level with". */
export function compareRateWords(current: number | null, reference: number | null): string | null {
  if (current == null || reference == null) return null;
  const diff = current - reference;
  if (Math.abs(diff) <= 1) return "level with";
  return `${Math.abs(diff)} ${Math.abs(diff) === 1 ? "point" : "points"} ${diff > 0 ? "above" : "below"}`;
}

/** Whole days before the start, for "at this point" (rounded up, so 6.2 days out reads as 7 days). */
export function daysBeforeStart(start: Date, now: Date): number {
  return Math.max(0, Math.ceil((start.getTime() - now.getTime()) / 86_400_000));
}

/** "30 days before", "1 day before", "By the start". */
export function comparisonDayLabel(day: ComparisonDay): string {
  if (day === 0) return "By the start";
  return `${day} ${day === 1 ? "day" : "days"} before`;
}

/** Whose events the usual is taken from, in plain words. */
export type ComparisonPool = { kind: "group" } | { kind: "tag"; tag: string } | { kind: "all" };

export function poolLabel(pool: ComparisonPool): string {
  if (pool.kind === "group") return "your other events in this group";
  if (pool.kind === "tag") return `your events tagged “${pool.tag}”`;
  return "your past events";
}

/**
 * The headline: "Registrations are 12% ahead of your last event at this
 * point (7 days before the start)." Before the start this compares the
 * same point; afterwards the totals by the start.
 */
export function comparisonHeadline(input: { current: EventBenchmark; previous: EventBenchmark | null; usual: UsualBenchmark | null; started: boolean; daysOut: number }): string | null {
  const { current, previous, usual, started, daysOut } = input;
  const mine = started ? current.atDays[0] : current.registrations;
  const point = started ? "by the start" : daysOut === 0 ? "at this point (the day of the event)" : `at this point (${daysOut} ${daysOut === 1 ? "day" : "days"} before the start)`;
  const vsPrevious = previous ? compareWords(mine, started ? previous.atDays[0] : previous.atSamePoint) : null;
  const vsUsual = usual ? compareWords(mine, started ? usual.atDays[0] : usual.atSamePoint) : null;
  const parts: string[] = [];
  if (vsPrevious) parts.push(`${vsPrevious} your last event`);
  if (vsUsual) parts.push(`${vsUsual} your usual`);
  if (parts.length === 0) return null;
  return `Registrations are ${parts.join(" and ")} ${point}.`;
}
