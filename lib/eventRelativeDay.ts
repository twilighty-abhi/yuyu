import { eventOperatingDayRange, operatingDayOf, type CheckInDayDate } from "@/lib/checkInDays";
import { formatRelativeDay } from "@/lib/format/datetime";

/*
 * The relative-day chip in the event-management header ("Today", "Tomorrow",
 * "3 days ago"). Isomorphic, no I/O.
 *
 * While an event runs it reads "Today" on every one of its days, worked out
 * like per-day check-in (docs/DAILY_CHECK_IN.md): operating days in the
 * event's time zone that begin at `checkInDayStartMinute` (04:00 by default),
 * so the desk still reads "Today" after midnight on a late night. A multi-day
 * event also names the day ("Today · Day 2 of 3"). Before the event the chip
 * counts calendar days to its start; afterwards, calendar days since its end.
 */

export type RelativeDayEvent = {
  startDateTime: Date | string;
  endDateTime?: Date | string | null;
  timezone: string;
  checkInDayStartMinute?: number | null;
};

function daysBetween(from: CheckInDayDate, to: CheckInDayDate): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);
}

export function eventRelativeDay(event: RelativeDayEvent, now: Date = new Date()): string {
  const start = new Date(event.startDateTime);
  const end = event.endDateTime ? new Date(event.endDateTime) : null;
  if (end && end.getTime() > start.getTime()) {
    const { first, last } = eventOperatingDayRange({
      startDateTime: start,
      endDateTime: end,
      timezone: event.timezone,
      checkInDayStartMinute: event.checkInDayStartMinute,
    });
    const today = operatingDayOf(now, event.timezone, event.checkInDayStartMinute);
    if (today >= first && today <= last) {
      const total = daysBetween(first, last) + 1;
      return total > 1 ? `Today · Day ${daysBetween(first, today) + 1} of ${total}` : "Today";
    }
    // The last instant of the event, so an event ending at midnight belongs to the day before.
    if (today > last) return formatRelativeDay(new Date(end.getTime() - 1), event.timezone, now);
  }
  return formatRelativeDay(start, event.timezone, now);
}
