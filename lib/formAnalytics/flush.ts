import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { formCounterStore, type FormCounterStore, type FormScope, type PendingFormPair } from "@/lib/formAnalytics/store";
import { FORM_STEPS, capFieldKeys } from "@/lib/formAnalytics/normalize";

/*
 * The scheduler side of registration form counting: once a minute
 * (runOutboxScheduler, right after the page visit flush) the counters
 * gathered since the last pass are added to EventFormDailyStat and
 * EventFormFieldDailyStat (events' own forms), and the event group store's
 * to EventGroupFormDailyStat and EventGroupFormFieldDailyStat (group forms,
 * docs/EVENT_GROUPS.md). Taking a day removes it from the store, so each
 * count is added exactly once even when every replica runs the pass; a
 * failed write puts it back. Counts are signed, and a stored count never
 * goes below zero (a withdrawal can arrive on a day with nothing to take from).
 */

const BATCH = 200;
/** Event-days (or group-days) per pass, so one pass stays short even after an outage. */
const MAX_PAIRS_PER_PASS = 2_000;

export type FormFlushResult = { eventDays: number; failed: number };

/**
 * Where each scope's counts go. Fixed identifiers only (never input), so
 * Prisma.raw here can only ever name these tables and columns.
 */
const TABLES: Record<FormScope, { daily: Prisma.Sql; fields: Prisma.Sql; id: Prisma.Sql; parent: Prisma.Sql }> = {
  event: { daily: Prisma.raw(`"EventFormDailyStat"`), fields: Prisma.raw(`"EventFormFieldDailyStat"`), id: Prisma.raw(`"eventId"`), parent: Prisma.raw(`"Event"`) },
  group: { daily: Prisma.raw(`"EventGroupFormDailyStat"`), fields: Prisma.raw(`"EventGroupFormFieldDailyStat"`), id: Prisma.raw(`"groupId"`), parent: Prisma.raw(`"EventGroup"`) },
};

async function writePair(pair: PendingFormPair, scope: FormScope) {
  // In the group store `eventId` holds the event group's id.
  const { day, eventId: ownerId, counts: c } = pair;
  const { daily, fields, id, parent } = TABLES[scope];
  await prisma.$transaction(async (tx) => {
    // WHERE EXISTS: an event (or group) deleted since the step simply loses its counts.
    if (FORM_STEPS.some((step) => c[step] !== 0)) {
      await tx.$executeRaw`
        INSERT INTO ${daily} (${id}, "day", "opened", "started", "blocked", "submitted", "registered", "mobileRegistered", "existing", "refusedClosed", "refusedInvalid", "refusedLimited", "refusedOther", "abandoned")
        SELECT ${ownerId}, CAST(${day} AS date),
          GREATEST(0, CAST(${c.opened} AS integer)), GREATEST(0, CAST(${c.started} AS integer)), GREATEST(0, CAST(${c.blocked} AS integer)),
          GREATEST(0, CAST(${c.submitted} AS integer)), GREATEST(0, CAST(${c.registered} AS integer)), GREATEST(0, CAST(${c.mobileRegistered} AS integer)),
          GREATEST(0, CAST(${c.existing} AS integer)), GREATEST(0, CAST(${c.refusedClosed} AS integer)), GREATEST(0, CAST(${c.refusedInvalid} AS integer)),
          GREATEST(0, CAST(${c.refusedLimited} AS integer)), GREATEST(0, CAST(${c.refusedOther} AS integer)), GREATEST(0, CAST(${c.abandoned} AS integer))
        WHERE EXISTS (SELECT 1 FROM ${parent} WHERE "id" = ${ownerId})
        ON CONFLICT (${id}, "day") DO UPDATE SET
          "opened" = GREATEST(0, ${daily}."opened" + CAST(${c.opened} AS integer)),
          "started" = GREATEST(0, ${daily}."started" + CAST(${c.started} AS integer)),
          "blocked" = GREATEST(0, ${daily}."blocked" + CAST(${c.blocked} AS integer)),
          "submitted" = GREATEST(0, ${daily}."submitted" + CAST(${c.submitted} AS integer)),
          "registered" = GREATEST(0, ${daily}."registered" + CAST(${c.registered} AS integer)),
          "mobileRegistered" = GREATEST(0, ${daily}."mobileRegistered" + CAST(${c.mobileRegistered} AS integer)),
          "existing" = GREATEST(0, ${daily}."existing" + CAST(${c.existing} AS integer)),
          "refusedClosed" = GREATEST(0, ${daily}."refusedClosed" + CAST(${c.refusedClosed} AS integer)),
          "refusedInvalid" = GREATEST(0, ${daily}."refusedInvalid" + CAST(${c.refusedInvalid} AS integer)),
          "refusedLimited" = GREATEST(0, ${daily}."refusedLimited" + CAST(${c.refusedLimited} AS integer)),
          "refusedOther" = GREATEST(0, ${daily}."refusedOther" + CAST(${c.refusedOther} AS integer)),
          "abandoned" = GREATEST(0, ${daily}."abandoned" + CAST(${c.abandoned} AS integer))
      `;
    }
    if (pair.fields.size === 0) return;
    const existingRows = await tx.$queryRaw<Array<{ fieldKey: string }>>`
      SELECT "fieldKey" FROM ${fields} WHERE ${id} = ${ownerId} AND "day" = CAST(${day} AS date)
    `;
    const rows = capFieldKeys(new Set(existingRows.map((row) => row.fieldKey)), pair.fields);
    for (const [fieldKey, value] of rows) {
      await tx.$executeRaw`
        INSERT INTO ${fields} (${id}, "day", "fieldKey", "lastTouched", "furthest", "blocked")
        SELECT ${ownerId}, CAST(${day} AS date), ${fieldKey}, GREATEST(0, CAST(${value.l} AS integer)), GREATEST(0, CAST(${value.x} AS integer)), GREATEST(0, CAST(${value.b} AS integer))
        WHERE EXISTS (SELECT 1 FROM ${parent} WHERE "id" = ${ownerId})
        ON CONFLICT (${id}, "day", "fieldKey") DO UPDATE SET
          "lastTouched" = GREATEST(0, ${fields}."lastTouched" + CAST(${value.l} AS integer)),
          "furthest" = GREATEST(0, ${fields}."furthest" + CAST(${value.x} AS integer)),
          "blocked" = GREATEST(0, ${fields}."blocked" + CAST(${value.b} AS integer))
      `;
    }
  });
}

/**
 * One pass over one scope's store: events' forms by default, `"group"` for
 * event group forms. Never throws: a store outage returns what was done so far.
 */
export async function flushFormAnalytics(store?: FormCounterStore, scope: FormScope = "event"): Promise<FormFlushResult> {
  const source = store ?? formCounterStore(scope);
  const result: FormFlushResult = { eventDays: 0, failed: 0 };
  try {
    while (result.eventDays + result.failed < MAX_PAIRS_PER_PASS) {
      const pairs = await source.take(BATCH);
      if (pairs.length === 0) break;
      for (const pair of pairs) {
        try {
          await writePair(pair, scope);
          result.eventDays += 1;
        } catch {
          result.failed += 1;
          await source.restore(pair).catch(() => undefined);
        }
      }
      if (result.failed > 0) break;
    }
  } catch {
    // The store is unreachable; the counters wait for the next pass.
  }
  return result;
}

/** One pass over the event group forms' store (EventGroupFormDailyStat, EventGroupFormFieldDailyStat). */
export function flushGroupFormAnalytics(store?: FormCounterStore): Promise<FormFlushResult> {
  return flushFormAnalytics(store, "group");
}
