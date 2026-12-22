"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { CalendarDays } from "lucide-react";
import { Field } from "@/components/ui/field";
import { Dropdown } from "@/components/ui/select";
import { Callout } from "@/components/ui/display";
import type { CheckInDay } from "@/lib/checkInDays";
import { checkInDayStorageKey, deskUrlForDay, rememberedCheckInDay } from "@/lib/checkInDayPicker";

/**
 * Which event day the check-in desk is working on (docs/DAILY_CHECK_IN.md).
 * Today by default; a device remembers its last choice for this event, and a
 * warning stays up while the desk is on a day that isn't today.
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
    if (fromUrl) {
      window.localStorage.setItem(checkInDayStorageKey(eventId), selected.date);
      return;
    }
    const remembered = rememberedCheckInDay(window.localStorage.getItem(checkInDayStorageKey(eventId)), days);
    if (remembered && remembered.date !== selected.date) router.replace(deskUrlForDay(window.location.search, remembered.date), { scroll: false });
  }, [days, eventId, fromUrl, router, selected.date]);

  const choose = (date: string) => {
    window.localStorage.setItem(checkInDayStorageKey(eventId), date);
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
