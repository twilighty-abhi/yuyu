import "server-only";

import { prisma } from "@/lib/db";
import { counterStore, type CounterStore, type PendingPair } from "@/lib/pageAnalytics/store";
import { MAX_SOURCES_PER_DAY, OTHER_SOURCE, parseSourceKey, sourceKey, type TrafficSource } from "@/lib/pageAnalytics/normalize";

/*
 * The scheduler side of page visit counting: once a minute (runOutboxScheduler)
 * the counters gathered since the last pass are added to EventPageDailyStat
 * (including the Partners section views of the sponsor report) and
 * EventTrafficSource (event pages) and to EventGroupPageDailyStat and
 * EventGroupTrafficSource (event group pages). Every replica may run it at
 * once: taking an event-day or group-day removes it from the store, so each
 * count is added exactly once. A failed write puts it back for the next pass.
 */

const BATCH = 200;
/** Event-days per pass, so one pass stays short even after an outage. */
const MAX_PAIRS_PER_PASS = 2_000;

export type FlushResult = { eventDays: number; views: number; failed: number };

/**
 * Sources beyond MAX_SOURCES_PER_DAY for one event-day (or group-day) are added to "other",
 * so a stream of made-up utm values cannot grow the table without limit.
 */
export function capSources(existing: ReadonlySet<string>, incoming: Map<string, { views: number; registrations: number }>) {
  const kept = new Map<string, { source: TrafficSource; views: number; registrations: number }>();
  let count = existing.size;
  const other = sourceKey({ source: OTHER_SOURCE, medium: "", campaign: "" });
  for (const [name, value] of incoming) {
    const parsed = parseSourceKey(name);
    if (!parsed) continue;
    let target = sourceKey(parsed);
    if (!existing.has(target) && !kept.has(target)) {
      if (count >= MAX_SOURCES_PER_DAY && target !== other) target = other;
      if (!existing.has(target) && !kept.has(target)) count += 1;
    }
    const entry = kept.get(target) ?? { source: parseSourceKey(target)!, views: 0, registrations: 0 };
    entry.views += value.views;
    entry.registrations += value.registrations;
    kept.set(target, entry);
  }
  return [...kept.values()];
}

async function writePair(pair: PendingPair) {
  if (pair.kind === "group") return writeGroupPair(pair.day, pair.groupId, pair);
  return writeEventPair(pair.day, pair.eventId, pair);
}

async function writeEventPair(day: string, eventId: string, pair: PendingPair) {
  const { counts, visitors } = pair;
  await prisma.$transaction(async (tx) => {
    // WHERE EXISTS: an event deleted since the view simply loses its counts.
    if (counts.views || counts.mobile || counts.short || counts.sponsors || visitors) {
      await tx.$executeRaw`
        INSERT INTO "EventPageDailyStat" ("eventId", "day", "views", "visitors", "mobileViews", "shortLinkVisits", "sponsorSectionViews")
        SELECT ${eventId}, CAST(${day} AS date), CAST(${counts.views} AS integer), CAST(${visitors} AS integer), CAST(${counts.mobile} AS integer), CAST(${counts.short} AS integer), CAST(${counts.sponsors} AS integer)
        WHERE EXISTS (SELECT 1 FROM "Event" WHERE "id" = ${eventId})
        ON CONFLICT ("eventId", "day") DO UPDATE SET
          "views" = "EventPageDailyStat"."views" + EXCLUDED."views",
          "visitors" = GREATEST("EventPageDailyStat"."visitors", EXCLUDED."visitors"),
          "mobileViews" = "EventPageDailyStat"."mobileViews" + EXCLUDED."mobileViews",
          "shortLinkVisits" = "EventPageDailyStat"."shortLinkVisits" + EXCLUDED."shortLinkVisits",
          "sponsorSectionViews" = "EventPageDailyStat"."sponsorSectionViews" + EXCLUDED."sponsorSectionViews"
      `;
    }
    if (pair.sources.size === 0) return;
    const existingRows = await tx.$queryRaw<Array<{ source: string; medium: string; campaign: string }>>`
      SELECT "source", "medium", "campaign" FROM "EventTrafficSource" WHERE "eventId" = ${eventId} AND "day" = CAST(${day} AS date)
    `;
    const existing = new Set(existingRows.map((row) => sourceKey(row)));
    for (const entry of capSources(existing, pair.sources)) {
      await tx.$executeRaw`
        INSERT INTO "EventTrafficSource" ("eventId", "day", "source", "medium", "campaign", "views", "registrations")
        SELECT ${eventId}, CAST(${day} AS date), ${entry.source.source}, ${entry.source.medium}, ${entry.source.campaign}, CAST(${entry.views} AS integer), CAST(${entry.registrations} AS integer)
        WHERE EXISTS (SELECT 1 FROM "Event" WHERE "id" = ${eventId})
        ON CONFLICT ("eventId", "day", "source", "medium", "campaign") DO UPDATE SET
          "views" = "EventTrafficSource"."views" + EXCLUDED."views",
          "registrations" = "EventTrafficSource"."registrations" + EXCLUDED."registrations"
      `;
    }
  });
}

/** The same for an event group's page, into EventGroupPageDailyStat and EventGroupTrafficSource. */
async function writeGroupPair(day: string, groupId: string, pair: PendingPair) {
  const { counts, visitors } = pair;
  await prisma.$transaction(async (tx) => {
    // WHERE EXISTS: a group deleted since the view simply loses its counts.
    if (counts.views || counts.mobile || counts.short || visitors) {
      await tx.$executeRaw`
        INSERT INTO "EventGroupPageDailyStat" ("groupId", "day", "views", "visitors", "mobileViews", "shortLinkVisits")
        SELECT ${groupId}, CAST(${day} AS date), CAST(${counts.views} AS integer), CAST(${visitors} AS integer), CAST(${counts.mobile} AS integer), CAST(${counts.short} AS integer)
        WHERE EXISTS (SELECT 1 FROM "EventGroup" WHERE "id" = ${groupId})
        ON CONFLICT ("groupId", "day") DO UPDATE SET
          "views" = "EventGroupPageDailyStat"."views" + EXCLUDED."views",
          "visitors" = GREATEST("EventGroupPageDailyStat"."visitors", EXCLUDED."visitors"),
          "mobileViews" = "EventGroupPageDailyStat"."mobileViews" + EXCLUDED."mobileViews",
          "shortLinkVisits" = "EventGroupPageDailyStat"."shortLinkVisits" + EXCLUDED."shortLinkVisits"
      `;
    }
    if (pair.sources.size === 0) return;
    const existingRows = await tx.$queryRaw<Array<{ source: string; medium: string; campaign: string }>>`
      SELECT "source", "medium", "campaign" FROM "EventGroupTrafficSource" WHERE "groupId" = ${groupId} AND "day" = CAST(${day} AS date)
    `;
    const existing = new Set(existingRows.map((row) => sourceKey(row)));
    for (const entry of capSources(existing, pair.sources)) {
      await tx.$executeRaw`
        INSERT INTO "EventGroupTrafficSource" ("groupId", "day", "source", "medium", "campaign", "views", "registrations")
        SELECT ${groupId}, CAST(${day} AS date), ${entry.source.source}, ${entry.source.medium}, ${entry.source.campaign}, CAST(${entry.views} AS integer), CAST(${entry.registrations} AS integer)
        WHERE EXISTS (SELECT 1 FROM "EventGroup" WHERE "id" = ${groupId})
        ON CONFLICT ("groupId", "day", "source", "medium", "campaign") DO UPDATE SET
          "views" = "EventGroupTrafficSource"."views" + EXCLUDED."views",
          "registrations" = "EventGroupTrafficSource"."registrations" + EXCLUDED."registrations"
      `;
    }
  });
}

/** One pass. Never throws: a store outage returns what was done so far. */
export async function flushPageAnalytics(store: CounterStore = counterStore()): Promise<FlushResult> {
  const result: FlushResult = { eventDays: 0, views: 0, failed: 0 };
  try {
    while (result.eventDays + result.failed < MAX_PAIRS_PER_PASS) {
      const pairs = await store.take(BATCH);
      if (pairs.length === 0) break;
      for (const pair of pairs) {
        try {
          await writePair(pair);
          result.eventDays += 1;
          result.views += pair.counts.views;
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
