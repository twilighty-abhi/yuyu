import "server-only";

import { prisma } from "@/lib/db";
import { formCounterStore, type FormCounterStore, type PendingFormPair } from "@/lib/formAnalytics/store";
import { FORM_STEPS, capFieldKeys } from "@/lib/formAnalytics/normalize";

/*
 * The scheduler side of registration form counting: once a minute
 * (runOutboxScheduler, right after the page visit flush) the counters
 * gathered since the last pass are added to EventFormDailyStat and
 * EventFormFieldDailyStat. Taking an event-day removes it from the store, so
 * each count is added exactly once even when every replica runs the pass; a
 * failed write puts it back. Counts are signed, and a stored count never
 * goes below zero (a withdrawal can arrive on a day with nothing to take from).
 */

const BATCH = 200;
/** Event-days per pass, so one pass stays short even after an outage. */
const MAX_PAIRS_PER_PASS = 2_000;

export type FormFlushResult = { eventDays: number; failed: number };

async function writePair(pair: PendingFormPair) {
  const { day, eventId, counts: c } = pair;
  await prisma.$transaction(async (tx) => {
    // WHERE EXISTS: an event deleted since the step simply loses its counts.
    if (FORM_STEPS.some((step) => c[step] !== 0)) {
      await tx.$executeRaw`
        INSERT INTO "EventFormDailyStat" ("eventId", "day", "opened", "started", "blocked", "submitted", "registered", "mobileRegistered", "existing", "refusedClosed", "refusedInvalid", "refusedLimited", "refusedOther", "abandoned")
        SELECT ${eventId}, CAST(${day} AS date),
          GREATEST(0, CAST(${c.opened} AS integer)), GREATEST(0, CAST(${c.started} AS integer)), GREATEST(0, CAST(${c.blocked} AS integer)),
          GREATEST(0, CAST(${c.submitted} AS integer)), GREATEST(0, CAST(${c.registered} AS integer)), GREATEST(0, CAST(${c.mobileRegistered} AS integer)),
          GREATEST(0, CAST(${c.existing} AS integer)), GREATEST(0, CAST(${c.refusedClosed} AS integer)), GREATEST(0, CAST(${c.refusedInvalid} AS integer)),
          GREATEST(0, CAST(${c.refusedLimited} AS integer)), GREATEST(0, CAST(${c.refusedOther} AS integer)), GREATEST(0, CAST(${c.abandoned} AS integer))
        WHERE EXISTS (SELECT 1 FROM "Event" WHERE "id" = ${eventId})
        ON CONFLICT ("eventId", "day") DO UPDATE SET
          "opened" = GREATEST(0, "EventFormDailyStat"."opened" + CAST(${c.opened} AS integer)),
          "started" = GREATEST(0, "EventFormDailyStat"."started" + CAST(${c.started} AS integer)),
          "blocked" = GREATEST(0, "EventFormDailyStat"."blocked" + CAST(${c.blocked} AS integer)),
          "submitted" = GREATEST(0, "EventFormDailyStat"."submitted" + CAST(${c.submitted} AS integer)),
          "registered" = GREATEST(0, "EventFormDailyStat"."registered" + CAST(${c.registered} AS integer)),
          "mobileRegistered" = GREATEST(0, "EventFormDailyStat"."mobileRegistered" + CAST(${c.mobileRegistered} AS integer)),
          "existing" = GREATEST(0, "EventFormDailyStat"."existing" + CAST(${c.existing} AS integer)),
          "refusedClosed" = GREATEST(0, "EventFormDailyStat"."refusedClosed" + CAST(${c.refusedClosed} AS integer)),
          "refusedInvalid" = GREATEST(0, "EventFormDailyStat"."refusedInvalid" + CAST(${c.refusedInvalid} AS integer)),
          "refusedLimited" = GREATEST(0, "EventFormDailyStat"."refusedLimited" + CAST(${c.refusedLimited} AS integer)),
          "refusedOther" = GREATEST(0, "EventFormDailyStat"."refusedOther" + CAST(${c.refusedOther} AS integer)),
          "abandoned" = GREATEST(0, "EventFormDailyStat"."abandoned" + CAST(${c.abandoned} AS integer))
      `;
    }
    if (pair.fields.size === 0) return;
    const existingRows = await tx.$queryRaw<Array<{ fieldKey: string }>>`
      SELECT "fieldKey" FROM "EventFormFieldDailyStat" WHERE "eventId" = ${eventId} AND "day" = CAST(${day} AS date)
    `;
    const rows = capFieldKeys(new Set(existingRows.map((row) => row.fieldKey)), pair.fields);
    for (const [fieldKey, value] of rows) {
      await tx.$executeRaw`
        INSERT INTO "EventFormFieldDailyStat" ("eventId", "day", "fieldKey", "lastTouched", "furthest", "blocked")
        SELECT ${eventId}, CAST(${day} AS date), ${fieldKey}, GREATEST(0, CAST(${value.l} AS integer)), GREATEST(0, CAST(${value.x} AS integer)), GREATEST(0, CAST(${value.b} AS integer))
        WHERE EXISTS (SELECT 1 FROM "Event" WHERE "id" = ${eventId})
        ON CONFLICT ("eventId", "day", "fieldKey") DO UPDATE SET
          "lastTouched" = GREATEST(0, "EventFormFieldDailyStat"."lastTouched" + CAST(${value.l} AS integer)),
          "furthest" = GREATEST(0, "EventFormFieldDailyStat"."furthest" + CAST(${value.x} AS integer)),
          "blocked" = GREATEST(0, "EventFormFieldDailyStat"."blocked" + CAST(${value.b} AS integer))
      `;
    }
  });
}

/** One pass. Never throws: a store outage returns what was done so far. */
export async function flushFormAnalytics(store: FormCounterStore = formCounterStore()): Promise<FormFlushResult> {
  const result: FormFlushResult = { eventDays: 0, failed: 0 };
  try {
    while (result.eventDays + result.failed < MAX_PAIRS_PER_PASS) {
      const pairs = await store.take(BATCH);
      if (pairs.length === 0) break;
      for (const pair of pairs) {
        try {
          await writePair(pair);
          result.eventDays += 1;
        } catch {
          result.failed += 1;
          await store.restore(pair).catch(() => undefined);
        }
      }
      if (result.failed > 0) break;
    }
  } catch {
    // The store is unreachable; the counters wait for the next pass.
  }
  return result;
}
