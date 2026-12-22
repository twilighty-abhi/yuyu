import "server-only";

import { prisma } from "@/lib/db";
import { checkInDayFromDbDate, checkInDayToDbDate, currentCheckInDay, eventCheckInDays, isCheckInDayDate, type CheckInDay } from "@/lib/checkInDays";

/*
 * Per-day check-in for the mobile API (docs/DAILY_CHECK_IN.md, contract
 * 1.1.0). Everything here returns null or nothing for events without per-day
 * check-in, so their responses stay exactly as before.
 */

export type DailyEvent = { days: CheckInDay[]; today: CheckInDay };

/** The event's days and today's day, or null when the event doesn't check in per day. */
export async function loadDailyEvent(eventId: string, now: Date = new Date()): Promise<DailyEvent | null> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { dailyCheckIn: true, startDateTime: true, endDateTime: true, timezone: true, checkInDayStartMinute: true },
  });
  if (!event?.dailyCheckIn) return null;
  return { days: eventCheckInDays(event), today: currentCheckInDay(event, now) };
}

/** Check-in time per event day for each registration, keyed by RSVP id. */
export async function dayCheckInsFor(eventId: string, rsvpIds: readonly string[]): Promise<Map<string, Record<string, string>>> {
  const byRsvp = new Map<string, Record<string, string>>();
  if (rsvpIds.length === 0) return byRsvp;
  const rows = await prisma.rsvpDayCheckIn.findMany({
    where: { eventId, rsvpId: { in: [...rsvpIds] } },
    select: { rsvpId: true, day: true, checkedInAt: true },
    orderBy: { day: "asc" },
  });
  for (const row of rows) {
    const entry = byRsvp.get(row.rsvpId) ?? {};
    entry[checkInDayFromDbDate(row.day)] = row.checkedInAt.toISOString();
    byRsvp.set(row.rsvpId, entry);
  }
  return byRsvp;
}

/** Adds `dayCheckIns` to guest DTOs of a per-day event; leaves them untouched otherwise. */
export async function withDayCheckIns<T extends { rsvpId: string }>(eventId: string, daily: DailyEvent | null, guests: T[]): Promise<Array<T & { dayCheckIns?: Record<string, string> }>> {
  if (!daily) return guests;
  const byRsvp = await dayCheckInsFor(eventId, guests.map((guest) => guest.rsvpId));
  return guests.map((guest) => ({ ...guest, dayCheckIns: byRsvp.get(guest.rsvpId) ?? {} }));
}

/** A requested day for a per-day event: valid and one of the event's days, else undefined. */
export function eventDay(daily: DailyEvent, value: unknown): CheckInDay | undefined {
  return isCheckInDayDate(value) ? daily.days.find((day) => day.date === value) : undefined;
}

export { checkInDayToDbDate };
