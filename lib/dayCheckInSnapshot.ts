import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { MAX_CHECK_IN_DAYS, checkInDayFromDbDate, checkInDayToDbDate, isCheckInDayDate } from "@/lib/checkInDays";

/*
 * Per-day entry check-ins in registration and team undo snapshots
 * (docs/DAILY_CHECK_IN.md). Optional, so snapshots written before per-day
 * check-in existed still restore. The actor is not kept: like list
 * check-ins, history is not rewritten on undo.
 */

/** Must match the `RsvpDayCheckIn_known_source` database constraint. */
export const DAY_CHECK_IN_SOURCES = ["online", "offline-sync", "venue-station", "mobile-scan", "mobile-manual", "enable-backfill"] as const;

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
 * Recreate a restored registration's day check-ins. Only days of an event
 * that still checks in each day separately come back; `RSVP.checkedInAt` is
 * restored from the snapshot by the caller.
 */
export async function restoreDayCheckInsTx(
  tx: Prisma.TransactionClient,
  entries: ReadonlyArray<{ rsvpId: string; eventId: string; snapshot: DayCheckInSnapshot | undefined }>,
): Promise<void> {
  const rows = entries.flatMap((entry) => (entry.snapshot ?? []).map((day) => ({
    eventId: entry.eventId,
    rsvpId: entry.rsvpId,
    day: checkInDayToDbDate(day.day),
    checkedInAt: new Date(day.checkedInAt),
    source: day.source,
  })));
  if (rows.length === 0) return;
  const eventIds = [...new Set(rows.map((row) => row.eventId))];
  const daily = new Set((await tx.event.findMany({ where: { id: { in: eventIds }, dailyCheckIn: true }, select: { id: true } })).map((event) => event.id));
  const keep = rows.filter((row) => daily.has(row.eventId));
  if (keep.length) await tx.rsvpDayCheckIn.createMany({ data: keep, skipDuplicates: true });
}
