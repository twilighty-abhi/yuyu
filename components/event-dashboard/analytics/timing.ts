/**
 * Pure helpers for "When people sign up" on the event Analytics tab: the
 * weekday × hour heatmap, lead-time buckets and the fill forecast. Free of
 * Prisma and React so they can be unit-tested; the loaders live in
 * lib/eventDashboard/timing.ts.
 */
import { percentOf } from "./metrics";

const DAY_MS = 86_400_000;

/* ---------- Heatmap ---------- */

/** One database row: ISO weekday (1 = Monday … 7 = Sunday), local hour 0–23, sign-ups. */
export type HeatmapCount = { weekday: number; hour: number; count: number };

export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
export const WEEKDAYS_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** "12 AM", "9 AM", "12 PM", "6 PM": the dashboard's 12-hour clock. */
export function hourLabel(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  return `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "AM" : "PM"}`;
}

/** "7 PM – 8 PM" for the hour starting at `hour`. */
export function hourRangeLabel(hour: number): string {
  return `${hourLabel(hour)} – ${hourLabel(hour + 1)}`;
}

/** Colour step 0..4 for a cell: 0 is empty, 4 the busiest cell. */
export function heatLevel(count: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || max <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((count / max) * 4))) as 1 | 2 | 3 | 4;
}

export type SignupHeatmap = {
  /** `cells[weekday 0 = Monday][hour]`. */
  cells: number[][];
  total: number;
  max: number;
  /** The busiest single hour of the week; the earliest wins a tie. */
  peak: { weekday: number; hour: number; count: number } | null;
  /** Busiest weekday (0 = Monday) and hour of day over the whole week. */
  topWeekday: { weekday: number; count: number } | null;
  topHour: { hour: number; count: number } | null;
};

function topIndex(values: number[]): { index: number; count: number } | null {
  let best: { index: number; count: number } | null = null;
  for (let index = 0; index < values.length; index++) {
    const count = values[index]!;
    if (count > 0 && (best == null || count > best.count)) best = { index, count };
  }
  return best;
}

/** Fills the 7 × 24 grid from at most 168 database rows; null when there are no sign-ups. */
export function signupHeatmap(rows: HeatmapCount[]): SignupHeatmap | null {
  const cells = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  for (const row of rows) {
    if (row.weekday < 1 || row.weekday > 7 || row.hour < 0 || row.hour > 23 || row.count <= 0) continue;
    cells[row.weekday - 1]![row.hour]! += row.count;
  }
  const total = cells.flat().reduce((sum, count) => sum + count, 0);
  if (total === 0) return null;
  let peak: SignupHeatmap["peak"] = null;
  for (let weekday = 0; weekday < 7; weekday++) {
    for (let hour = 0; hour < 24; hour++) {
      const count = cells[weekday]![hour]!;
      if (count > 0 && (peak == null || count > peak.count)) peak = { weekday, hour, count };
    }
  }
  const weekday = topIndex(cells.map((hours) => hours.reduce((sum, count) => sum + count, 0)));
  const hour = topIndex(Array.from({ length: 24 }, (_, h) => cells.reduce((sum, hours) => sum + hours[h]!, 0)));
  return {
    cells,
    total,
    max: Math.max(...cells.flat()),
    peak,
    topWeekday: weekday ? { weekday: weekday.index, count: weekday.count } : null,
    topHour: hour ? { hour: hour.index, count: hour.count } : null,
  };
}

/** "Most sign-ups came on Tuesdays between 7 PM and 8 PM (14)." */
export function heatmapSentence(heatmap: SignupHeatmap): string {
  if (!heatmap.peak) return "";
  const { weekday, hour, count } = heatmap.peak;
  return `The busiest hour was ${WEEKDAYS[weekday]} ${hourRangeLabel(hour).replace(" – ", " to ")} with ${count} sign-up${count === 1 ? "" : "s"}.`;
}

/* ---------- Lead time ---------- */

/** One database row: whole days before the start (capped at 31), with going and checked-in counts. */
export type LeadDayCount = { day: number; count: number; going: number; checkedIn: number };

export const LEAD_BUCKETS = [
  { key: "under-1", label: "Less than a day", from: 0, to: 0 },
  { key: "1-2", label: "1–2 days", from: 1, to: 2 },
  { key: "3-7", label: "3–7 days", from: 3, to: 7 },
  { key: "8-14", label: "8–14 days", from: 8, to: 14 },
  { key: "15-30", label: "15–30 days", from: 15, to: 30 },
  { key: "31+", label: "More than 30 days", from: 31, to: Number.POSITIVE_INFINITY },
] as const;

export type LeadBucket = {
  key: (typeof LEAD_BUCKETS)[number]["key"];
  label: string;
  count: number;
  /** Share of all sign-ups, 0..1. */
  share: number;
  going: number;
  checkedIn: number;
  /** Checked in as a whole percentage of going in this bucket; null without anyone going. */
  turnout: number | null;
};

/** The six lead-time buckets (always all six, so the bars line up); null when nobody signed up. */
export function leadTimeBuckets(rows: LeadDayCount[]): { buckets: LeadBucket[]; total: number } | null {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  if (total === 0) return null;
  const buckets = LEAD_BUCKETS.map((bucket) => {
    const inside = rows.filter((row) => row.day >= bucket.from && row.day <= bucket.to);
    const count = inside.reduce((sum, row) => sum + row.count, 0);
    const going = inside.reduce((sum, row) => sum + row.going, 0);
    const checkedIn = inside.reduce((sum, row) => sum + row.checkedIn, 0);
    return { key: bucket.key, label: bucket.label, count, share: count / total, going, checkedIn, turnout: percentOf(checkedIn, going) };
  });
  return { buckets, total };
}

/** "9 days", "1 day", "less than a day" for a median lead time. */
export function leadDaysLabel(days: number): string {
  if (!Number.isFinite(days) || days < 1) return "less than a day";
  const rounded = days < 10 ? Math.round(days * 10) / 10 : Math.round(days);
  const text = String(rounded).replace(/\.0$/, "");
  return `${text} ${rounded === 1 ? "day" : "days"}`;
}

/* ---------- Pace and forecast ---------- */

/** Below these the pace is too thin to project. */
export const FORECAST_MIN_SIGNUPS = 10;
export const FORECAST_MIN_ACTIVE_DAYS = 3;

export type FillForecast =
  | { kind: "full-by"; date: Date; perDay: number }
  | { kind: "projected"; projected: number; capacity: number | null; perDay: number };

/**
 * A straight-line estimate from the last seven days: when the event fills, or
 * how many places are taken by the start. Null after the start, when already
 * full, or when there are fewer than 10 places taken or fewer than 3 active
 * days in the last week. Always shown as an estimate.
 */
export function forecastFill(input: { placesTaken: number; capacity: number | null; lastWeek: number; activeDays: number; start: Date; now: Date }): FillForecast | null {
  const { placesTaken, capacity, lastWeek, activeDays, start, now } = input;
  if (now.getTime() >= start.getTime()) return null;
  if (placesTaken < FORECAST_MIN_SIGNUPS || activeDays < FORECAST_MIN_ACTIVE_DAYS || lastWeek <= 0) return null;
  const limit = capacity != null && capacity > 0 ? capacity : null;
  if (limit != null && placesTaken >= limit) return null;
  const perDay = lastWeek / 7;
  const daysLeft = (start.getTime() - now.getTime()) / DAY_MS;
  if (limit != null) {
    const daysToFull = (limit - placesTaken) / perDay;
    if (daysToFull < daysLeft) return { kind: "full-by", date: new Date(now.getTime() + daysToFull * DAY_MS), perDay };
  }
  const projected = Math.round(placesTaken + perDay * daysLeft);
  return { kind: "projected", projected: limit != null ? Math.min(limit, projected) : projected, capacity: limit, perDay };
}

/** "about 1.7 a day", "about 12 a day". */
export function perDayLabel(perDay: number): string {
  const rounded = perDay >= 10 ? Math.round(perDay) : Math.round(perDay * 10) / 10;
  return `about ${String(rounded).replace(/\.0$/, "")} a day`;
}
