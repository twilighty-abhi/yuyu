"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { CalendarDays } from "lucide-react";
import { Field } from "@/components/ui/field";
import { Dropdown } from "@/components/ui/select";
import { Callout } from "@/components/ui/display";
import type { CheckInDay } from "@/lib/checkInDays";
import { checkInDayStorageKey, checkInDayToStore, deskUrlForDay, rememberedCheckInDay } from "@/lib/checkInDayPicker";

function remember(key: string, date: string, todayDate: string) {
  const stored = checkInDayToStore(date, todayDate);
  if (stored) window.localStorage.setItem(key, stored);
  else window.localStorage.removeItem(key);
}

/**
 * Which event day the check-in desk is working on (docs/DAILY_CHECK_IN.md).
 * Today by default; a device remembers its last choice for this event until
 * the operating day changes, and a warning stays up while the desk is on a
 * day that isn't today.
 */
export function CheckInDayPicker({ eventId, days, selected, todayDate, fromUrl }: {
  eventId: string;
  days: CheckInDay[];
  selected: CheckInDay;
  todayDate: string;
  /** The day came from the URL; otherwise a remembered choice may replace today. */
  fromUrl: boolean;
}) {
  const router = useRouter();

  useEffect(() => {
    const key = checkInDayStorageKey(eventId);
    if (fromUrl) {
      // A day in the URL wins for this load but is remembered only until the operating day changes.
      remember(key, selected.date, todayDate);
      return;
    }
    const remembered = rememberedCheckInDay(window.localStorage.getItem(key), days, todayDate);
    if (!remembered) window.localStorage.removeItem(key);
    else if (remembered.date !== selected.date) router.replace(deskUrlForDay(window.location.search, remembered.date), { scroll: false });
  }, [days, eventId, fromUrl, router, selected.date, todayDate]);

  const choose = (date: string) => {
    remember(checkInDayStorageKey(eventId), date, todayDate);
    router.replace(deskUrlForDay(window.location.search, date), { scroll: false });
  };

  const notToday = selected.date !== todayDate;
  return (
    <section aria-labelledby="check-in-day-title" className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex items-start gap-2.5">
          <CalendarDays aria-hidden className="mt-0.5 size-5 shrink-0 text-ink-muted" />
          <div>
            <h2 id="check-in-day-title" className="text-label text-ink">Checking in for</h2>
            <p className="text-sm text-ink-muted">This event has a separate check-in for each day.</p>
          </div>
        </div>
        <Field label="Event day" hideLabel className="sm:w-64">
          <Dropdown value={selected.date} onChange={(event) => choose(event.target.value)}>
            {days.map((day) => (
              <option key={day.date} value={day.date}>
                {day.date === todayDate ? `${day.label} (today)` : day.label}
              </option>
            ))}
          </Dropdown>
        </Field>
      </div>
      {notToday ? (
        <Callout tone="warning" role="status">
          This desk is checking people in for {selected.label}, not today. Scans and searches count for that day.
        </Callout>
      ) : null}
    </section>
  );
}
