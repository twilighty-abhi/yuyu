import type { CheckInDay } from "@/lib/checkInDays";

/*
 * The check-in desk's day picker for events with per-day check-in
 * (docs/DAILY_CHECK_IN.md). The chosen day lives in the desk URL (`?day=`) so
 * the server renders that day's counts and Recent list; each device also
 * remembers its last choice per event until the operating day changes.
 * Client-safe, no I/O.
 */

export function checkInDayStorageKey(eventId: string): string {
  return `yuyu.checkInDay.${eventId}`;
}

/**
 * The stored choice: the day picked and the operating day it was picked on.
 * It lapses when the operating day changes, so a desk never keeps checking
 * people in for yesterday after the night has passed.
 */
type StoredChoice = { date: string; chosenOn: string };

/**
 * What to keep in storage after choosing `date` on operating day `todayDate`:
 * nothing when the choice is today itself (today is the default anyway).
 */
export function checkInDayToStore(date: string, todayDate: string): string | null {
  if (date === todayDate) return null;
  return JSON.stringify({ date, chosenOn: todayDate } satisfies StoredChoice);
}

/**
 * The remembered day, only when it was chosen on today's operating day and
 * is still one of the event's days. Older plain-date values are ignored.
 */
export function rememberedCheckInDay(stored: string | null | undefined, days: readonly CheckInDay[], todayDate: string): CheckInDay | null {
  if (!stored) return null;
  let choice: Partial<StoredChoice>;
  try {
    choice = JSON.parse(stored) as Partial<StoredChoice>;
  } catch {
    return null;
  }
  if (!choice || typeof choice !== "object" || choice.chosenOn !== todayDate || typeof choice.date !== "string") return null;
  return days.find((day) => day.date === choice.date) ?? null;
}

/** Desk heading for the per-day counter: "Today" or the picked day's label. */
export function checkInDayHeading(selected: CheckInDay, todayDate: string): string {
  return selected.date === todayDate ? `Today · ${selected.label}` : selected.label;
}

/** The desk URL for a day, keeping any other query parameters. */
export function deskUrlForDay(currentSearch: string, date: string): string {
  const params = new URLSearchParams(currentSearch);
  params.set("day", date);
  return `?${params.toString()}`;
}

/** "New day starts at" choices: every half hour from 00:00 to 12:00 (MAX_CHECK_IN_DAY_START_MINUTE). */
export function dayStartOptions(): Array<{ minute: number; label: string }> {
  return Array.from({ length: 25 }, (_, index) => {
    const minute = index * 30;
    const label = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
    return { minute, label };
  });
}
