import "server-only";

import { RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  checkInDayFromDbDate,
  checkInDayToDbDate,
  currentCheckInDay,
  eventCheckInDays,
  resolveCheckInDay,
  type CheckInDay,
  type CheckInDayEvent,
  type ResolvedCheckInDay,
} from "@/lib/checkInDays";

/*
 * Per-day entry check-in state for the check-in desk, the PIN station and
 * check-in lists (docs/DAILY_CHECK_IN.md). Every function takes an event the
 * caller has already authorised and scopes its reads to that event's id.
 * Events without "Separate check-in for each day" resolve to day null and the
 * callers keep their whole-event behaviour.
 */

export type DailyCheckInEvent = CheckInDayEvent & { id: string; dailyCheckIn: boolean };

/** The day a desk action applies to: the requested day (validated) or today; null for non-daily events. */
export function deskCheckInDay(event: DailyCheckInEvent, requested: unknown, now: Date = new Date()): ResolvedCheckInDay {
  return resolveCheckInDay(event, requested, now);
}

/** The day a PIN station acts on: always today on the server, never chosen by the client. */
export function stationCheckInDay(event: DailyCheckInEvent, now: Date = new Date()): CheckInDay | null {
  return event.dailyCheckIn ? currentCheckInDay(event, now) : null;
}

/** When each of `rsvpIds` checked in on `day` (only those that did). */
export async function dayCheckInTimes(eventId: string, rsvpIds: readonly string[], day: string): Promise<Map<string, Date>> {
  if (rsvpIds.length === 0) return new Map();
  const rows = await prisma.rsvpDayCheckIn.findMany({
    where: { eventId, day: checkInDayToDbDate(day), rsvpId: { in: [...rsvpIds] } },
    select: { rsvpId: true, checkedInAt: true },
  });
  return new Map(rows.map((row) => [row.rsvpId, row.checkedInAt]));
}

/**
 * The check-in time a desk row shows: for a daily event the chosen day's
 * check-in (null when not checked in that day), otherwise `RSVP.checkedInAt`.
 */
export async function dayCheckInTime(eventId: string, rsvp: { id: string; checkedInAt: Date | null }, day: CheckInDay | null): Promise<Date | null> {
  if (!day) return rsvp.checkedInAt;
  return (await dayCheckInTimes(eventId, [rsvp.id], day.date)).get(rsvp.id) ?? null;
}

export type DayCheckInCount = { date: string; number: number; label: string; checkedIn: number };

export type CheckInStats = {
  confirmed: number;
  /** For a daily event: checked in on `day`; otherwise checked in at all. */
  checkedIn: number;
  /** Daily events only: people checked in on at least one day. */
  checkedInAnyDay?: number;
  /** Daily events only: the day `checkedIn` counts. */
  day?: CheckInDay;
  /** Daily events only: every event day with its count. */
  days?: DayCheckInCount[];
};

/** Desk and station counters: confirmed and checked in, per day for daily events. */
export async function loadCheckInStats(event: DailyCheckInEvent, day: CheckInDay | null): Promise<CheckInStats> {
  const [confirmed, checkedInAnyDay] = await Promise.all([
    prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } }),
    prisma.rSVP.count({ where: { eventId: event.id, checkedInAt: { not: null } } }),
  ]);
  if (!event.dailyCheckIn || !day) return { confirmed, checkedIn: checkedInAnyDay };
  const grouped = await prisma.rsvpDayCheckIn.groupBy({ by: ["day"], where: { eventId: event.id }, _count: { _all: true } });
  const byDay = new Map(grouped.map((row) => [checkInDayFromDbDate(row.day), row._count._all]));
  const days = eventCheckInDays(event).map((item) => ({ ...item, checkedIn: byDay.get(item.date) ?? 0 }));
  return { confirmed, checkedIn: byDay.get(day.date) ?? 0, checkedInAnyDay, day, days };
}

/**
 * The event day whose entry check-in a custom list's "Only after entry
 * check-in" rule looks at: the list's own day, or today when the list isn't
 * tied to one. Null for events without per-day check-in (whole-event entry).
 */
export function listEntryDay(event: DailyCheckInEvent, list: { eventDay: Date | null }, now: Date = new Date()): string | null {
  if (!event.dailyCheckIn) return null;
  return list.eventDay ? checkInDayFromDbDate(list.eventDay) : currentCheckInDay(event, now).date;
}

/** Entry check-in times for a list's rule: that day's for per-day events, else `RSVP.checkedInAt`. */
export async function listEntryTimes(
  event: DailyCheckInEvent,
  list: { eventDay: Date | null },
  rsvps: ReadonlyArray<{ id: string; checkedInAt: Date | null }>,
): Promise<Map<string, Date | null>> {
  const day = listEntryDay(event, list);
  if (!day) return new Map(rsvps.map((rsvp) => [rsvp.id, rsvp.checkedInAt]));
  const times = await dayCheckInTimes(event.id, rsvps.map((rsvp) => rsvp.id), day);
  return new Map(rsvps.map((rsvp) => [rsvp.id, times.get(rsvp.id) ?? null]));
}
