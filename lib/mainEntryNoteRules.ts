import { eventCheckInDays, operatingDayOf, type CheckInDayDate } from "@/lib/checkInDays";
import { zonedDatetimeLocalValue } from "@/lib/timeZone";

/*
 * The "Not checked in at main entry today" note (docs/EVENT_GROUPS.md,
 * "Main-entry note"). When a pass holder is checked in at an activity of an
 * event group, and the group has a main-entry event running today, staff see
 * a small note if that pass has no main-entry check-in for today. The note
 * never blocks entry. Pure and isomorphic: lib/core/mainEntryNote.ts loads
 * the rows, this file decides.
 */

export const MAIN_ENTRY_NOTE_TEXT = "Not checked in at main entry today";

export type MainEntryForNote = {
  startDateTime: Date | string;
  endDateTime: Date | string;
  timezone: string;
  dailyCheckIn: boolean;
  checkInDayStartMinute?: number | null;
  /** This pass's registration at the main entry, or null when it has none. */
  rsvp: { checkedInAt: Date | string | null; dayCheckIns: ReadonlyArray<CheckInDayDate> } | null;
};

/** The calendar date (YYYY-MM-DD) of an instant in a time zone. */
function localDate(instant: Date | string, timeZone: string): CheckInDayDate {
  return zonedDatetimeLocalValue(new Date(instant), timeZone).slice(0, 10);
}

/**
 * The main-entry day `now` falls on, or null when this main entry doesn't run
 * today. A main entry with per-day check-in uses its own operating day (the
 * day a scan there would record, docs/DAILY_CHECK_IN.md); any other main
 * entry runs on each calendar date, in the group's time zone, from the date
 * it starts to the date it ends.
 */
export function mainEntryDayToday(event: MainEntryForNote, groupTimeZone: string, now: Date): CheckInDayDate | null {
  if (event.dailyCheckIn) {
    const today = operatingDayOf(now, event.timezone, event.checkInDayStartMinute);
    return eventCheckInDays(event).some((day) => day.date === today) ? today : null;
  }
  const today = localDate(now, groupTimeZone);
  const first = localDate(event.startDateTime, groupTimeZone);
  const lastInstant = new Date(new Date(event.endDateTime).getTime() - 1);
  const last = localDate(lastInstant, groupTimeZone);
  return today >= first && today <= (last < first ? first : last) ? today : null;
}

/**
 * Whether to show the note: at least one main entry runs today and the pass
 * has no check-in for today at any of them. A main entry with per-day
 * check-in counts only today's day check-in; any other main entry counts its
 * one whole-event check-in. No main entry today means no note.
 */
export function isNotAtMainEntryToday(mainEntries: ReadonlyArray<MainEntryForNote>, groupTimeZone: string, now: Date): boolean {
  let runsToday = false;
  for (const event of mainEntries) {
    const day = mainEntryDayToday(event, groupTimeZone, now);
    if (!day) continue;
    runsToday = true;
    if (!event.rsvp) continue;
    if (event.dailyCheckIn ? event.rsvp.dayCheckIns.includes(day) : event.rsvp.checkedInAt != null) return false;
  }
  return runsToday;
}
