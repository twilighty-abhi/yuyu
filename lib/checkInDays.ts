import { cachedDateTimeFormat } from "@/lib/format/intlCache";
import { safeTimeZone } from "@/lib/timeZone";

/*
 * Per-day entry check-in for multi-day events (docs/DAILY_CHECK_IN.md). An
 * event that turns on "Separate check-in for each day" gets one entry
 * check-in per operating day. Isomorphic: the offline client uses it too, so
 * there are no server imports.
 *
 * An operating day is a calendar date in the event's time zone that starts at
 * `checkInDayStartMinute` local time (04:00 by default), so a late-night
 * session still counts for the evening it began. Days are worked out from
 * wall-clock parts, never by adding 24 hours, so clock changes can't shift them.
 */

/** Longest run of days an event can check in separately; also caps CSV day columns. */
export const MAX_CHECK_IN_DAYS = 31;
export const DEFAULT_CHECK_IN_DAY_START_MINUTE = 240;
/** "New day starts at" may be set from 00:00 to 12:00 (minutes after local midnight). */
export const MAX_CHECK_IN_DAY_START_MINUTE = 720;

/** A day as stored in `RsvpDayCheckIn.day`: `YYYY-MM-DD`. */
export type CheckInDayDate = string;

export type CheckInDay = {
  date: CheckInDayDate;
  /** 1-based position within the event. */
  number: number;
  /** "Day 1 · Sat 6 Mar". */
  label: string;
};

export type CheckInDayEvent = {
  startDateTime: Date | string;
  endDateTime: Date | string;
  timezone: string;
  checkInDayStartMinute?: number | null;
};

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isCheckInDayDate(value: unknown): value is CheckInDayDate {
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function clampDayStart(minute: number | null | undefined): number {
  if (minute == null || !Number.isFinite(minute)) return DEFAULT_CHECK_IN_DAY_START_MINUTE;
  return Math.min(MAX_CHECK_IN_DAY_START_MINUTE, Math.max(0, Math.trunc(minute)));
}

function localParts(instant: Date, timeZone: string) {
  const parts = cachedDateTimeFormat("en-CA", {
    timeZone: safeTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day"), minutes: get("hour") * 60 + get("minute") };
}

/** Adds whole calendar days to a `YYYY-MM-DD` date (calendar arithmetic, no time zone). */
export function addCheckInDays(date: CheckInDayDate, days: number): CheckInDayDate {
  const at = new Date(`${date}T00:00:00.000Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

function daysBetween(from: CheckInDayDate, to: CheckInDayDate): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);
}

function localDateOf(parts: { year: number; month: number; day: number }): CheckInDayDate {
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

/** The operating day an instant falls on, in the event's time zone. */
export function operatingDayOf(instant: Date | string, timeZone: string, dayStartMinute?: number | null): CheckInDayDate {
  const at = new Date(instant);
  const parts = localParts(at, timeZone);
  const date = localDateOf(parts);
  return parts.minutes < clampDayStart(dayStartMinute) ? addCheckInDays(date, -1) : date;
}

/**
 * Day 1 is the local calendar date the event starts on. An event that starts
 * before the day-start time (say 02:00, or 09:00 with days starting at 10:00)
 * would otherwise get a phantom Day 1 on the previous date; scans before the
 * day-start on that first date still clamp to Day 1.
 */
export function eventOperatingDayRange(event: CheckInDayEvent): { first: CheckInDayDate; last: CheckInDayDate } {
  const startOperating = operatingDayOf(event.startDateTime, event.timezone, event.checkInDayStartMinute);
  const startLocal = localDateOf(localParts(new Date(event.startDateTime), event.timezone));
  const first = startLocal > startOperating ? startLocal : startOperating;
  const end = new Date(new Date(event.endDateTime).getTime() - 1);
  const last = operatingDayOf(end, event.timezone, event.checkInDayStartMinute);
  return { first, last: last < first ? first : last };
}

/** How many operating days the event spans, uncapped. */
export function eventDayCount(event: CheckInDayEvent): number {
  const { first, last } = eventOperatingDayRange(event);
  return daysBetween(first, last) + 1;
}

/** "Sat 6 Mar" for a `YYYY-MM-DD` date (the date itself, not an instant, so no zone shift). */
export function formatCheckInDate(date: CheckInDayDate): string {
  return cachedDateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T12:00:00.000Z`)).replace(",", "");
}

export function checkInDayLabel(number: number, date: CheckInDayDate): string {
  return `Day ${number} · ${formatCheckInDate(date)}`;
}

/** The event's operating days in order, at most MAX_CHECK_IN_DAYS. */
export function eventCheckInDays(event: CheckInDayEvent): CheckInDay[] {
  const { first } = eventOperatingDayRange(event);
  const count = Math.min(MAX_CHECK_IN_DAYS, eventDayCount(event));
  return Array.from({ length: count }, (_, index) => {
    const date = addCheckInDays(first, index);
    return { date, number: index + 1, label: checkInDayLabel(index + 1, date) };
  });
}

/** Whether "Separate check-in for each day" can be turned on: 2 to MAX_CHECK_IN_DAYS days. */
export function isDailyCheckInEligible(event: CheckInDayEvent): boolean {
  const count = eventDayCount(event);
  return count >= 2 && count <= MAX_CHECK_IN_DAYS;
}

/** Why the setting can't be turned on, for organisers; null when it can. */
export function dailyCheckInIneligibility(event: CheckInDayEvent): string | null {
  const count = eventDayCount(event);
  if (count < 2) return "The event runs on one day.";
  if (count > MAX_CHECK_IN_DAYS) return `The event runs on more than ${MAX_CHECK_IN_DAYS} days.`;
  return null;
}

/**
 * Today's operating day, clamped to the event: before Day 1 counts as Day 1
 * (early arrivals) and after the last day as the last day.
 */
export function currentCheckInDay(event: CheckInDayEvent, now: Date = new Date()): CheckInDay {
  const days = eventCheckInDays(event);
  const today = operatingDayOf(now, event.timezone, event.checkInDayStartMinute);
  if (today <= days[0]!.date) return days[0]!;
  return days.find((day) => day.date === today) ?? days[days.length - 1]!;
}

/** The event day an instant counts for, clamped like `currentCheckInDay` (offline sync, backfill). */
export function checkInDayForInstant(event: CheckInDayEvent, instant: Date | string): CheckInDay {
  return currentCheckInDay(event, new Date(instant));
}

export type ResolvedCheckInDay = { ok: true; day: CheckInDay | null } | { ok: false; error: string };

/**
 * The day a check-in action applies to. Events without daily check-in always
 * resolve to null (whole-event check-in, as before). For daily events a
 * requested day must be one of the event's days; no request means today.
 */
export function resolveCheckInDay(
  event: CheckInDayEvent & { dailyCheckIn: boolean },
  requested: unknown,
  now: Date = new Date(),
): ResolvedCheckInDay {
  if (!event.dailyCheckIn) return { ok: true, day: null };
  if (requested == null || requested === "") return { ok: true, day: currentCheckInDay(event, now) };
  if (!isCheckInDayDate(requested)) return { ok: false, error: "Pick a day of this event." };
  const day = eventCheckInDays(event).find((candidate) => candidate.date === requested);
  return day ? { ok: true, day } : { ok: false, error: "Pick a day of this event." };
}

export const FUTURE_CHECK_IN_DAY = "You can't check in for a future day.";

/**
 * Whether `date` is after today's operating day (clamped like
 * `currentCheckInDay`, so Day 1 is open for early arrivals). Check-ins for a
 * day that hasn't started are refused; viewing, searching and undoing aren't.
 */
export function isFutureCheckInDay(event: CheckInDayEvent, date: CheckInDayDate, now: Date = new Date()): boolean {
  return date > currentCheckInDay(event, now).date;
}

/** `YYYY-MM-DD` ⇄ the UTC-midnight `Date` Prisma uses for a `@db.Date` column. */
export function checkInDayToDbDate(date: CheckInDayDate): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export function checkInDayFromDbDate(value: Date): CheckInDayDate {
  return value.toISOString().slice(0, 10);
}
