import "server-only";

import { randomBytes } from "node:crypto";
import Redis from "ioredis";
import { REDIS_FAIL_FAST_OPTIONS } from "@/lib/redisOptions";
import { sourceKey, type TrafficSource } from "@/lib/pageAnalytics/normalize";

/*
 * Short-lived counters for page visits, between the request that counts a
 * view and the scheduler pass that adds it to PostgreSQL (flush.ts). Redis
 * in production, so every replica adds to the same counters and a hot event
 * page never contends on one database row; an in-process map when no Redis
 * is configured (development and tests).
 *
 * Unique visitors are a HyperLogLog per event and day over hashes salted
 * with a random value that changes every UTC day. The salt lives only here,
 * expires after two days, and is never written to the database, so a stored
 * count cannot be linked back to a visitor.
 */

export type DayCounts = { views: number; mobile: number; short: number };
export type PendingPair = {
  day: string;
  eventId: string;
  counts: DayCounts;
  visitors: number;
  /** Source key (normalize.ts `sourceKey`) → entry views and registrations. */
  sources: Map<string, { views: number; registrations: number }>;
};

export type CounterStore = {
  dailySalt(day: string): Promise<string>;
  addView(day: string, eventId: string, view: { mobile: boolean; visitorHash: string; source: TrafficSource | null }): Promise<void>;
  addShortLinkVisit(day: string, eventId: string): Promise<void>;
  addRegistration(day: string, eventId: string, source: TrafficSource): Promise<void>;
  /** Removes and returns up to `limit` event-days with something to add. */
  take(limit: number): Promise<PendingPair[]>;
  /** Puts an event-day back after its database write failed. */
  restore(pair: PendingPair): Promise<void>;
};

/** Counters and salts outlive a missed scheduler pass by far, then expire. */
const COUNTER_TTL_SECONDS = 3 * 24 * 3600;
const SALT_TTL_SECONDS = 2 * 24 * 3600;
const PREFIX = "yuyu:pa:";
const DIRTY = `${PREFIX}dirty`;

const key = {
  salt: (day: string) => `${PREFIX}salt:${day}`,
  counts: (day: string, eventId: string) => `${PREFIX}c:${day}:${eventId}`,
  sourceViews: (day: string, eventId: string) => `${PREFIX}sv:${day}:${eventId}`,
  sourceRegistrations: (day: string, eventId: string) => `${PREFIX}sr:${day}:${eventId}`,
  visitors: (day: string, eventId: string) => `${PREFIX}u:${day}:${eventId}`,
};

const toInt = (value: string | undefined) => {
  const number = Number.parseInt(value ?? "0", 10);
  return Number.isFinite(number) && number > 0 ? number : 0;
};

function mergeSources(views: Record<string, string>, registrations: Record<string, string>) {
  const sources = new Map<string, { views: number; registrations: number }>();
  for (const [name, value] of Object.entries(views)) sources.set(name, { views: toInt(value), registrations: 0 });
  for (const [name, value] of Object.entries(registrations)) sources.set(name, { views: sources.get(name)?.views ?? 0, registrations: toInt(value) });
  return sources;
}

function redisStore(client: Redis): CounterStore {
  const run = async (multi: ReturnType<Redis["multi"]>) => {
    const replies = await multi.exec();
    const failed = replies?.find(([error]) => error)?.[0];
    if (!replies || failed) throw failed ?? new Error("no reply");
    return replies.map(([, value]) => value);
  };
  return {
    async dailySalt(day) {
      const existing = await client.get(key.salt(day));
      if (existing) return existing;
      await client.set(key.salt(day), randomBytes(32).toString("hex"), "EX", SALT_TTL_SECONDS, "NX");
      return (await client.get(key.salt(day))) ?? "";
    },
    async addView(day, eventId, view) {
      const counts = key.counts(day, eventId);
      const visitors = key.visitors(day, eventId);
      const multi = client.multi().hincrby(counts, "views", 1);
      if (view.mobile) multi.hincrby(counts, "mobile", 1);
      if (view.source) multi.hincrby(key.sourceViews(day, eventId), sourceKey(view.source), 1).expire(key.sourceViews(day, eventId), COUNTER_TTL_SECONDS);
      multi.pfadd(visitors, view.visitorHash).expire(visitors, COUNTER_TTL_SECONDS).expire(counts, COUNTER_TTL_SECONDS).sadd(DIRTY, `${day}:${eventId}`);
      await run(multi);
    },
    async addShortLinkVisit(day, eventId) {
      const counts = key.counts(day, eventId);
      await run(client.multi().hincrby(counts, "short", 1).expire(counts, COUNTER_TTL_SECONDS).sadd(DIRTY, `${day}:${eventId}`));
    },
    async addRegistration(day, eventId, source) {
      const registrations = key.sourceRegistrations(day, eventId);
      await run(client.multi().hincrby(registrations, sourceKey(source), 1).expire(registrations, COUNTER_TTL_SECONDS).sadd(DIRTY, `${day}:${eventId}`));
    },
    async take(limit) {
      const members = ((await client.spop(DIRTY, limit)) ?? []) as string[];
      const pairs: PendingPair[] = [];
      for (const member of members) {
        const [day, eventId] = member.split(":");
        if (!day || !eventId) continue;
        const [counts, views, registrations, , visitors] = (await run(
          client
            .multi()
            .hgetall(key.counts(day, eventId))
            .hgetall(key.sourceViews(day, eventId))
            .hgetall(key.sourceRegistrations(day, eventId))
            .del(key.counts(day, eventId), key.sourceViews(day, eventId), key.sourceRegistrations(day, eventId))
            .pfcount(key.visitors(day, eventId)),
        )) as [Record<string, string>, Record<string, string>, Record<string, string>, number, number];
        pairs.push({
          day,
          eventId,
          counts: { views: toInt(counts.views), mobile: toInt(counts.mobile), short: toInt(counts.short) },
          visitors: Number(visitors) || 0,
          sources: mergeSources(views, registrations),
        });
      }
      return pairs;
    },
    async restore(pair) {
      const counts = key.counts(pair.day, pair.eventId);
      const multi = client.multi();
      if (pair.counts.views) multi.hincrby(counts, "views", pair.counts.views);
      if (pair.counts.mobile) multi.hincrby(counts, "mobile", pair.counts.mobile);
      if (pair.counts.short) multi.hincrby(counts, "short", pair.counts.short);
      for (const [name, value] of pair.sources) {
        if (value.views) multi.hincrby(key.sourceViews(pair.day, pair.eventId), name, value.views);
        if (value.registrations) multi.hincrby(key.sourceRegistrations(pair.day, pair.eventId), name, value.registrations);
      }
      multi.expire(counts, COUNTER_TTL_SECONDS).sadd(DIRTY, `${pair.day}:${pair.eventId}`);
      await run(multi);
    },
  };
}

type MemoryState = {
  salts: Map<string, string>;
  pairs: Map<string, PendingPair>;
  visitors: Map<string, Set<string>>;
};

/** For development and tests without Redis: one process's counters, kept two days. */
export function memoryStore(state: MemoryState = { salts: new Map(), pairs: new Map(), visitors: new Map() }): CounterStore {
  const pair = (day: string, eventId: string) => {
    const id = `${day}:${eventId}`;
    let current = state.pairs.get(id);
    if (!current) {
      current = { day, eventId, counts: { views: 0, mobile: 0, short: 0 }, visitors: 0, sources: new Map() };
      state.pairs.set(id, current);
    }
    return current;
  };
  const source = (entry: PendingPair, name: string) => {
    let value = entry.sources.get(name);
    if (!value) {
      value = { views: 0, registrations: 0 };
      entry.sources.set(name, value);
    }
    return value;
  };
  /** Keeps today and yesterday only (a pass just after midnight still flushes yesterday). */
  const prune = (today: string) => {
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    for (const day of state.salts.keys()) if (day < yesterday) state.salts.delete(day);
    for (const id of state.visitors.keys()) if (id.slice(0, 10) < yesterday) state.visitors.delete(id);
  };
  return {
    async dailySalt(day) {
      if (!state.salts.has(day)) {
        state.salts.set(day, randomBytes(32).toString("hex"));
        prune(day);
      }
      return state.salts.get(day)!;
    },
    async addView(day, eventId, view) {
      const entry = pair(day, eventId);
      entry.counts.views += 1;
      if (view.mobile) entry.counts.mobile += 1;
      if (view.source) source(entry, sourceKey(view.source)).views += 1;
      const id = `${day}:${eventId}`;
      const seen = state.visitors.get(id) ?? new Set<string>();
      seen.add(view.visitorHash);
      state.visitors.set(id, seen);
    },
    async addShortLinkVisit(day, eventId) {
      pair(day, eventId).counts.short += 1;
    },
    async addRegistration(day, eventId, value) {
      source(pair(day, eventId), sourceKey(value)).registrations += 1;
    },
    async take(limit) {
      const taken: PendingPair[] = [];
      for (const [id, entry] of state.pairs) {
        if (taken.length >= limit) break;
        state.pairs.delete(id);
        taken.push({ ...entry, visitors: state.visitors.get(id)?.size ?? 0 });
      }
      return taken;
    },
    async restore(entry) {
      const current = pair(entry.day, entry.eventId);
      current.counts.views += entry.counts.views;
      current.counts.mobile += entry.counts.mobile;
      current.counts.short += entry.counts.short;
      for (const [name, value] of entry.sources) {
        const existing = source(current, name);
        existing.views += value.views;
        existing.registrations += value.registrations;
      }
    },
  };
}

// On globalThis: Server Actions, route handlers and pages can load separate
// copies of this module in one process, and they must share one store.
const STORE_KEY = Symbol.for("yuyu.pageAnalyticsStore");

export function counterStore(): CounterStore {
  const scope = globalThis as typeof globalThis & { [STORE_KEY]?: CounterStore };
  if (!scope[STORE_KEY]) {
    const url = process.env.REDIS_URL?.trim();
    if (url && /^rediss?:\/\//i.test(url)) {
      const client = new Redis(url, REDIS_FAIL_FAST_OPTIONS);
      client.on("error", () => console.warn("[pageAnalytics] Redis client error"));
      scope[STORE_KEY] = redisStore(client);
    } else {
      scope[STORE_KEY] = memoryStore();
    }
  }
  return scope[STORE_KEY]!;
}

/** Tests only: replace the process's store. */
export function setCounterStoreForTests(store: CounterStore | null) {
  const scope = globalThis as typeof globalThis & { [STORE_KEY]?: CounterStore };
  if (store) scope[STORE_KEY] = store;
  else delete scope[STORE_KEY];
}
