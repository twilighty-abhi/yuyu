import "server-only";

import { randomBytes } from "node:crypto";
import Redis from "ioredis";
import { REDIS_FAIL_FAST_OPTIONS } from "@/lib/redisOptions";
import { sourceKey, type PageTarget, type TrafficSource } from "@/lib/pageAnalytics/normalize";

/*
 * Short-lived counters for page visits, between the request that counts a
 * view and the scheduler pass that adds it to PostgreSQL (flush.ts). Redis
 * in production, so every replica adds to the same counters and a hot event
 * page never contends on one database row; an in-process map when no Redis
 * is configured (development and tests).
 *
 * Counts are kept per target (an event's pages or an event group's page) and
 * UTC day. Unique visitors are a HyperLogLog per target and day over hashes salted
 * with a random value that changes every UTC day. The salt lives only here,
 * expires after two days, and is never written to the database, so a stored
 * count cannot be linked back to a visitor.
 */

/** `sponsors`: page loads where the Partners section came into view (docs/SPONSOR_PORTAL.md, "Report"); events only. */
export type DayCounts = { views: number; mobile: number; short: number; sponsors: number };
type PendingCounts = {
  day: string;
  counts: DayCounts;
  visitors: number;
  /** Source key (normalize.ts `sourceKey`) → entry views and registrations. */
  sources: Map<string, { views: number; registrations: number }>;
};
/** One event-day or group-day with something to add to PostgreSQL. */
export type PendingPair = PendingCounts & ({ kind: "event"; eventId: string; groupId?: undefined } | { kind: "group"; groupId: string; eventId?: undefined });

/** An event id on its own means the event's pages, as before group pages were counted. */
export type TargetInput = string | PageTarget;

export type CounterStore = {
  dailySalt(day: string): Promise<string>;
  addView(day: string, target: TargetInput, view: { mobile: boolean; visitorHash: string; source: TrafficSource | null }): Promise<void>;
  addShortLinkVisit(day: string, target: TargetInput): Promise<void>;
  /** The event page's Partners section came into view once. */
  addSponsorSectionView(day: string, eventId: string): Promise<void>;
  addRegistration(day: string, target: TargetInput, source: TrafficSource): Promise<void>;
  /** Removes and returns up to `limit` event-days and group-days with something to add. */
  take(limit: number): Promise<PendingPair[]>;
  /** Puts an event-day or group-day back after its database write failed. */
  restore(pair: PendingPair): Promise<void>;
};

/** Counters and salts outlive a missed scheduler pass by far, then expire. */
const COUNTER_TTL_SECONDS = 3 * 24 * 3600;
const SALT_TTL_SECONDS = 2 * 24 * 3600;
const PREFIX = "yuyu:pa:";
const KINDS = ["event", "group"] as const;

const toTarget = (target: TargetInput): PageTarget => (typeof target === "string" ? { kind: "event", id: target } : target);
export const pairTarget = (pair: PendingPair): PageTarget => (pair.kind === "group" ? { kind: "group", id: pair.groupId } : { kind: "event", id: pair.eventId });
function newPair(day: string, target: PageTarget, rest: Omit<PendingCounts, "day">): PendingPair {
  return target.kind === "group" ? { day, kind: "group", groupId: target.id, ...rest } : { day, kind: "event", eventId: target.id, ...rest };
}

const saltKey = (day: string) => `${PREFIX}salt:${day}`;
const dirtyKey = (kind: PageTarget["kind"]) => (kind === "event" ? `${PREFIX}dirty` : `${PREFIX}g:dirty`);

/**
 * The Redis keys of one target and day. Event keys are unchanged from before
 * group pages were counted (`yuyu:pa:c:<day>:<eventId>`, queued in
 * `yuyu:pa:dirty`); group keys add `g:` after the prefix and have their own
 * queue, so a release that only knows events never takes a group-day.
 */
export function counterKeys(day: string, target: PageTarget) {
  const prefix = target.kind === "event" ? PREFIX : `${PREFIX}g:`;
  return {
    counts: `${prefix}c:${day}:${target.id}`,
    sourceViews: `${prefix}sv:${day}:${target.id}`,
    sourceRegistrations: `${prefix}sr:${day}:${target.id}`,
    visitors: `${prefix}u:${day}:${target.id}`,
    dirty: dirtyKey(target.kind),
    member: `${day}:${target.id}`,
  };
}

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
      const existing = await client.get(saltKey(day));
      if (existing) return existing;
      await client.set(saltKey(day), randomBytes(32).toString("hex"), "EX", SALT_TTL_SECONDS, "NX");
      return (await client.get(saltKey(day))) ?? "";
    },
    async addView(day, target, view) {
      const key = counterKeys(day, toTarget(target));
      const multi = client.multi().hincrby(key.counts, "views", 1);
      if (view.mobile) multi.hincrby(key.counts, "mobile", 1);
      if (view.source) multi.hincrby(key.sourceViews, sourceKey(view.source), 1).expire(key.sourceViews, COUNTER_TTL_SECONDS);
      multi.pfadd(key.visitors, view.visitorHash).expire(key.visitors, COUNTER_TTL_SECONDS).expire(key.counts, COUNTER_TTL_SECONDS).sadd(key.dirty, key.member);
      await run(multi);
    },
    async addShortLinkVisit(day, target) {
      const key = counterKeys(day, toTarget(target));
      await run(client.multi().hincrby(key.counts, "short", 1).expire(key.counts, COUNTER_TTL_SECONDS).sadd(key.dirty, key.member));
    },
    async addSponsorSectionView(day, eventId) {
      const key = counterKeys(day, { kind: "event", id: eventId });
      await run(client.multi().hincrby(key.counts, "sponsors", 1).expire(key.counts, COUNTER_TTL_SECONDS).sadd(key.dirty, key.member));
    },
    async addRegistration(day, target, source) {
      const key = counterKeys(day, toTarget(target));
      await run(client.multi().hincrby(key.sourceRegistrations, sourceKey(source), 1).expire(key.sourceRegistrations, COUNTER_TTL_SECONDS).sadd(key.dirty, key.member));
    },
    async take(limit) {
      const pairs: PendingPair[] = [];
      for (const kind of KINDS) {
        if (pairs.length >= limit) break;
        const members = ((await client.spop(dirtyKey(kind), limit - pairs.length)) ?? []) as string[];
        for (const member of members) {
          const [day, id] = member.split(":");
          if (!day || !id) continue;
          const key = counterKeys(day, { kind, id });
          const [counts, views, registrations, , visitors] = (await run(
            client.multi().hgetall(key.counts).hgetall(key.sourceViews).hgetall(key.sourceRegistrations).del(key.counts, key.sourceViews, key.sourceRegistrations).pfcount(key.visitors),
          )) as [Record<string, string>, Record<string, string>, Record<string, string>, number, number];
          pairs.push(
            newPair(day, { kind, id }, {
              counts: { views: toInt(counts.views), mobile: toInt(counts.mobile), short: toInt(counts.short), sponsors: toInt(counts.sponsors) },
              visitors: Number(visitors) || 0,
              sources: mergeSources(views, registrations),
            }),
          );
        }
      }
      return pairs;
    },
    async restore(pair) {
      const key = counterKeys(pair.day, pairTarget(pair));
      const multi = client.multi();
      if (pair.counts.views) multi.hincrby(key.counts, "views", pair.counts.views);
      if (pair.counts.mobile) multi.hincrby(key.counts, "mobile", pair.counts.mobile);
      if (pair.counts.short) multi.hincrby(key.counts, "short", pair.counts.short);
      if (pair.counts.sponsors) multi.hincrby(key.counts, "sponsors", pair.counts.sponsors);
      for (const [name, value] of pair.sources) {
        if (value.views) multi.hincrby(key.sourceViews, name, value.views);
        if (value.registrations) multi.hincrby(key.sourceRegistrations, name, value.registrations);
      }
      multi.expire(key.counts, COUNTER_TTL_SECONDS).sadd(key.dirty, key.member);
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
  // "<day>:<eventId>" or "<day>:g:<groupId>"; the day always comes first.
  const pairId = (day: string, target: PageTarget) => (target.kind === "event" ? `${day}:${target.id}` : `${day}:g:${target.id}`);
  const pair = (day: string, input: TargetInput) => {
    const target = toTarget(input);
    const id = pairId(day, target);
    let current = state.pairs.get(id);
    if (!current) {
      current = newPair(day, target, { counts: { views: 0, mobile: 0, short: 0, sponsors: 0 }, visitors: 0, sources: new Map() });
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
    async addView(day, target, view) {
      const entry = pair(day, target);
      entry.counts.views += 1;
      if (view.mobile) entry.counts.mobile += 1;
      if (view.source) source(entry, sourceKey(view.source)).views += 1;
      const id = pairId(day, toTarget(target));
      const seen = state.visitors.get(id) ?? new Set<string>();
      seen.add(view.visitorHash);
      state.visitors.set(id, seen);
    },
    async addShortLinkVisit(day, target) {
      pair(day, target).counts.short += 1;
    },
    async addSponsorSectionView(day, eventId) {
      pair(day, eventId).counts.sponsors += 1;
    },
    async addRegistration(day, target, value) {
      source(pair(day, target), sourceKey(value)).registrations += 1;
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
      const current = pair(entry.day, pairTarget(entry));
      current.counts.views += entry.counts.views;
      current.counts.mobile += entry.counts.mobile;
      current.counts.short += entry.counts.short;
      current.counts.sponsors += entry.counts.sponsors;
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
