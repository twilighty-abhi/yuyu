import { carriedLateness } from "@/lib/eventProgram";
import { fromWallClockMs, toWallClockMs } from "@/lib/recurrence";
import { safeTimeZone } from "@/lib/timeZone";

export type ScheduleItem = { id: string; title: string; description: string; startDateTime: Date; endDateTime: Date; delayMinutes: number; sortOrder: number };

/**
 * Live view of a running order. An item's `delayMinutes` is how late it runs;
 * the lateness carries to the following items only as far as it reaches
 * (`lib/eventProgram.ts` `carriedLateness`), so a break absorbs it.
 */
export function effectiveSchedule<T extends ScheduleItem>(items: T[]) {
  let previous: { plannedEnd: number; lateMinutes: number } | undefined;
  return [...items].sort((a, b) => a.sortOrder - b.sortOrder).map((item) => {
    const delay = carriedLateness(previous, item.startDateTime.getTime());
    const effectiveStart = new Date(item.startDateTime.getTime() + delay * 60_000);
    const effectiveEnd = new Date(item.endDateTime.getTime() + delay * 60_000);
    previous = { plannedEnd: item.endDateTime.getTime(), lateMinutes: delay + (Number.isFinite(item.delayMinutes) ? item.delayMinutes : 0) };
    return { ...item, effectiveStart, effectiveEnd, cumulativeDelayMinutes: delay };
  });
}

type SeriesScheduleItem = ScheduleItem & { delayInstanceId?: string | null };

/**
 * The occurrence that a live delay set now applies to: the one in progress,
 * else the next one. Null when every occurrence has ended.
 */
export function liveOccurrence<T extends { id: string; startDateTime: Date; endDateTime: Date }>(occurrences: T[], now: Date = new Date()): T | null {
  let best: T | null = null;
  for (const occurrence of occurrences) {
    if (occurrence.endDateTime <= now) continue;
    if (!best || occurrence.startDateTime < best.startDateTime) best = occurrence;
  }
  return best;
}

/**
 * A recurring series' running order for one occurrence. Items are entered
 * once, as times on one date of the series; each item belongs to the
 * occurrence nearest to it, and keeps the same local wall-clock distance from
 * the start of whichever occurrence is shown (so "18:30" stays 18:30 on every
 * date, across daylight-saving changes, in the series' time zone). A live
 * delay counts only on the occurrence it was set for.
 */
export function scheduleForOccurrence<T extends SeriesScheduleItem>(
  items: T[],
  occurrence: { id: string; startDateTime: Date },
  occurrenceStarts: Date[],
  timeZone: string,
): T[] {
  const zone = safeTimeZone(timeZone);
  const starts = occurrenceStarts.length > 0 ? occurrenceStarts.map((date) => date.getTime()) : [occurrence.startDateTime.getTime()];
  const target = toWallClockMs(occurrence.startDateTime.getTime(), zone);
  return items.map((item) => {
    const itemStart = item.startDateTime.getTime();
    const anchor = starts.reduce((nearest, start) => (Math.abs(start - itemStart) < Math.abs(nearest - itemStart) ? start : nearest));
    const shift = target - toWallClockMs(anchor, zone);
    const move = (date: Date) => new Date(fromWallClockMs(toWallClockMs(date.getTime(), zone) + shift, zone));
    return {
      ...item,
      startDateTime: move(item.startDateTime),
      endDateTime: move(item.endDateTime),
      delayMinutes: item.delayInstanceId === occurrence.id ? item.delayMinutes : 0,
    };
  });
}
