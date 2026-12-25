import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "@/lib/zod";
import { MAX_CHECK_IN_DAYS, checkInDayForInstant, checkInDayFromDbDate, checkInDayToDbDate, eventCheckInDays, isCheckInDayDate } from "@/lib/checkInDays";

/*
 * Per-day entry check-ins in registration and team undo snapshots
 * (docs/DAILY_CHECK_IN.md). Optional, so snapshots written before per-day
 * check-in existed still restore. The actor is not kept: like list
 * check-ins, history is not rewritten on undo.
 */

/** Must match the `RsvpDayCheckIn_known_source` database constraint. */
export const DAY_CHECK_IN_SOURCES = ["online", "offline-sync", "venue-station", "mobile-scan", "mobile-manual", "enable-backfill", "api"] as const;

export const dayCheckInSnapshotSchema = z
  .array(
    z.object({
      day: z.string().refine(isCheckInDayDate, "Invalid day."),
      checkedInAt: z.string().datetime(),
      source: z.enum(DAY_CHECK_IN_SOURCES),
    }),
  )
  .max(MAX_CHECK_IN_DAYS)
  .optional();

export type DayCheckInSnapshot = NonNullable<z.infer<typeof dayCheckInSnapshotSchema>>;

export const dayCheckInSnapshotSelect = { select: { day: true, checkedInAt: true, source: true } } as const;

export function toDayCheckInSnapshot(rows: ReadonlyArray<{ day: Date; checkedInAt: Date; source: string }>): DayCheckInSnapshot {
  return rows
    .filter((row): row is { day: Date; checkedInAt: Date; source: (typeof DAY_CHECK_IN_SOURCES)[number] } => (DAY_CHECK_IN_SOURCES as readonly string[]).includes(row.source))
    .map((row) => ({ day: checkInDayFromDbDate(row.day), checkedInAt: row.checkedInAt.toISOString(), source: row.source }));
}

/**
 * Recreate restored registrations' day check-ins against the event as it is
 * now, inside the restore transaction (after the caller has created each RSVP
 * with its snapshot `checkedInAt`):
 * - an event without per-day check-in gets no day rows, and keeps the
 *   whole-event `checkedInAt` from the snapshot;
 * - a per-day event keeps only snapshot days that are still event days; a
 *   registration that was checked in but has no surviving day (the event
 *   switched to per-day after the delete, or its dates moved) gets one row
 *   for the day its check-in time falls on (`enable-backfill`), as when the
 *   setting is turned on;
 * - `RSVP.checkedInAt` is then the earliest kept day (null when none).
 */
export async function restoreDayCheckInsTx(
  tx: Prisma.TransactionClient,
  entries: ReadonlyArray<{ rsvpId: string; eventId: string; snapshot: DayCheckInSnapshot | undefined }>,
): Promise<void> {
  if (entries.length === 0) return;
  const eventIds = [...new Set(entries.map((entry) => entry.eventId))];
  const events = await tx.event.findMany({
    where: { id: { in: eventIds }, dailyCheckIn: true },
    select: { id: true, startDateTime: true, endDateTime: true, timezone: true, checkInDayStartMinute: true },
  });
  if (events.length === 0) return;
  const eventById = new Map(events.map((event) => [event.id, { event, days: new Set(eventCheckInDays(event).map((day) => day.date)) }]));
  const dailyEntries = entries.filter((entry) => eventById.has(entry.eventId));
  if (dailyEntries.length === 0) return;
  const restored = await tx.rSVP.findMany({ where: { id: { in: dailyEntries.map((entry) => entry.rsvpId) } }, select: { id: true, checkedInAt: true } });
  const checkedInAt = new Map(restored.map((rsvp) => [rsvp.id, rsvp.checkedInAt]));

  for (const entry of dailyEntries) {
    const { event, days } = eventById.get(entry.eventId)!;
    let keep = (entry.snapshot ?? [])
      .filter((day) => days.has(day.day))
      .map((day) => ({ day: day.day, checkedInAt: new Date(day.checkedInAt), source: day.source as string }));
    const whole = checkedInAt.get(entry.rsvpId) ?? null;
    if (keep.length === 0 && whole) keep = [{ day: checkInDayForInstant(event, whole).date, checkedInAt: whole, source: "enable-backfill" }];
    if (keep.length > 0) {
      await tx.rsvpDayCheckIn.createMany({
        data: keep.map((day) => ({ eventId: entry.eventId, rsvpId: entry.rsvpId, day: checkInDayToDbDate(day.day), checkedInAt: day.checkedInAt, source: day.source })),
        skipDuplicates: true,
      });
    }
    const earliest = keep.reduce<Date | null>((min, day) => (min === null || day.checkedInAt < min ? day.checkedInAt : min), null);
    if ((earliest?.getTime() ?? null) !== (whole?.getTime() ?? null)) {
      await tx.rSVP.update({ where: { id: entry.rsvpId }, data: { checkedInAt: earliest } });
    }
  }
}
