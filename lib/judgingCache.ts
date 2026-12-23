import "server-only";

import { createHash } from "node:crypto";
import Redis from "ioredis";
import { prisma } from "@/lib/db";
import { REDIS_FAIL_FAST_OPTIONS } from "@/lib/redisOptions";

/*
 * Cache for the organiser judging aggregates of one event (docs/PERFORMANCE.md,
 * "Judging aggregate cache"): the results ranking (`loadJudgingResults`), the
 * Progress model (`loadJudgingProgress`) and the Judges list
 * (`loadJudgeProgress`). On a large hackathon each one reads every judge's
 * work on every project and costs up to a few hundred milliseconds, so
 * repeated views of the Judging tab, its page actions and the Awards picker
 * reuse one computation instead of repeating it.
 *
 * Correctness does not depend on catching every write. An entry is found only
 * under a key built from, all read fresh on each request:
 *
 * - the event's judging settings that shape the result (judging status,
 *   results publication, score method, judges-see-all, review target);
 * - the event's judging version: a counter that every judging write bumps
 *   after it commits (`invalidateJudgingAggregates`). It lives in Redis when
 *   `REDIS_URL` is set, so a write on one replica reaches every replica; in
 *   this process otherwise (development, a single instance);
 * - a stamp of the event's projects and teams (count and the sum of their
 *   `updatedAt`), which also catches projects removed, restored or renamed
 *   through registration and team changes (cancellations, moves, undo,
 *   team renames);
 * - a fingerprint of who may judge (eligible judges with name and email) and
 *   of each judge's conflicts of interest, which follow memberships, event
 *   grants and the judges' own registrations.
 *
 * What none of these see (an entrant renaming their account) shows after at
 * most JUDGING_CACHE_TTL_MS. Events with fewer than JUDGING_CACHE_MIN_PROJECTS
 * projects are not cached at all. If the version can't be read (Redis down), the
 * aggregate is computed without the cache, never served stale.
 *
 * Entries are this process's memory only, keyed by event id: callers resolve
 * the organisation and check organiser permission before asking, so an entry
 * is never reachable from another organisation or by a judge or the public
 * (whose views use their own, uncached loaders).
 */

export const JUDGING_CACHE_TTL_MS = 30_000;
/** Entries kept per process. One event holds at most four (results under each score method, Progress, Judges). */
export const JUDGING_CACHE_MAX_ENTRIES = 24;
/**
 * Events with fewer projects are computed on every request: their aggregates
 * take a few milliseconds, so caching them would only add staleness risk.
 */
export const JUDGING_CACHE_MIN_PROJECTS = 100;

const VERSION_PREFIX = "yuyu:judging-version:";
/** Versions outlive every entry by far; an expired one restarts at 0, under a key no live entry uses. */
const VERSION_TTL_MS = 7 * 24 * 3_600_000;
/** ioredis connection states in which Redis is known to be unreachable right now. */
const UNAVAILABLE_STATES = new Set(["reconnecting", "close", "end"]);

/** Where the per-event judging version is kept. `read` throws when it can't answer. */
export type JudgingVersionStore = {
  read(eventId: string): Promise<string>;
  bump(eventId: string): Promise<void>;
};

type Entry = { kind: string; eventId: string; expiresAt: number; promise: Promise<unknown> };

type CacheState = {
  entries: Map<string, Entry>;
  localVersions: Map<string, number>;
  store: JudgingVersionStore | null;
  minProjects: number;
  stats: { hits: number; misses: number; bypassed: number };
};

// On globalThis: Server Actions, route handlers and pages can load separate
// copies of this module in one process, and a bump in one must reach the others.
const STATE_KEY = Symbol.for("yuyu.judgingAggregateCache");

function state(): CacheState {
  const scope = globalThis as typeof globalThis & { [STATE_KEY]?: CacheState };
  scope[STATE_KEY] ??= { entries: new Map(), localVersions: new Map(), store: null, minProjects: JUDGING_CACHE_MIN_PROJECTS, stats: { hits: 0, misses: 0, bypassed: 0 } };
  return scope[STATE_KEY]!;
}

function localStore(): JudgingVersionStore {
  return {
    async read(eventId) {
      return `local:${state().localVersions.get(eventId) ?? 0}`;
    },
    async bump(eventId) {
      const versions = state().localVersions;
      versions.set(eventId, (versions.get(eventId) ?? 0) + 1);
    },
  };
}

function redisStore(url: string): JudgingVersionStore {
  const client = new Redis(url, REDIS_FAIL_FAST_OPTIONS);
  client.on("error", () => console.warn("[judgingCache] Redis client error"));
  return {
    async read(eventId) {
      if (UNAVAILABLE_STATES.has(client.status)) throw new Error("Redis unavailable");
      return `redis:${(await client.get(VERSION_PREFIX + eventId)) ?? "0"}`;
    },
    async bump(eventId) {
      const key = VERSION_PREFIX + eventId;
      const replies = await client.multi().incr(key).pexpire(key, VERSION_TTL_MS).exec();
      const failed = replies?.find(([error]) => error)?.[0];
      if (!replies || failed) throw failed ?? new Error("no reply");
    },
  };
}

function versionStore(): JudgingVersionStore {
  const current = state();
  if (!current.store) {
    const url = process.env.REDIS_URL?.trim();
    current.store = url && /^rediss?:\/\//i.test(url) ? redisStore(url) : localStore();
  }
  return current.store;
}

/** Drop this process's entries for one event. */
function dropEvent(eventId: string) {
  const { entries } = state();
  for (const [key, entry] of entries) if (entry.eventId === eventId) entries.delete(key);
}

/**
 * Call after any committed write that can change an event's judging
 * aggregates (scores, reviews, assignments, rubric, awards, projects, judging
 * settings). Bumps the shared version and drops this process's entries.
 * Never throws: a failed bump leaves other replicas at most
 * JUDGING_CACHE_TTL_MS behind.
 */
export async function invalidateJudgingAggregates(eventId: string): Promise<void> {
  dropEvent(eventId);
  try {
    await versionStore().bump(eventId);
  } catch {
    console.warn("[judgingCache] could not bump the judging version");
  }
  // A computation that started before the bump may have stored itself meanwhile.
  dropEvent(eventId);
}

/** A short, stable digest of the key parts (they can name every judge of the event). */
export function judgingKeyDigest(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

/**
 * Count of the event's projects and teams, and the sum of their `updatedAt`
 * in milliseconds: any insert, delete or update of one of those rows changes
 * it, whatever the clocks of the replicas that wrote them.
 */
export async function judgingDataStamp(eventId: string): Promise<{ stamp: string; projects: number }> {
  const [row] = await prisma.$queryRaw<Array<{ submissions: string; teams: string }>>`
    SELECT
      (SELECT count(*) || ':' || coalesce(sum((extract(epoch FROM "updatedAt") * 1000)::bigint), 0) FROM "Submission" WHERE "eventId" = ${eventId}) AS "submissions",
      (SELECT count(*) || ':' || coalesce(sum((extract(epoch FROM "updatedAt") * 1000)::bigint), 0) FROM "Team" WHERE "eventId" = ${eventId}) AS "teams"`;
  return { stamp: `${row?.submissions ?? "-"}/${row?.teams ?? "-"}`, projects: Number.parseInt(row?.submissions ?? "0", 10) || 0 };
}

/**
 * Deep-freeze the plain objects and arrays of a shared value (rows, their
 * averages, lists), so a caller that tries to change it fails loudly instead
 * of changing other requests' data. Maps, Sets and Dates are left as they are.
 */
function freezeShared<T>(value: T): T {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item || typeof item !== "object" || Object.isFrozen(item)) continue;
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype) continue;
    Object.freeze(item);
    for (const member of Object.values(item)) if (member && typeof member === "object") stack.push(member);
  }
  return value;
}

/**
 * Return the cached aggregate for `(kind, eventId, key)`, or compute it once
 * and keep it for JUDGING_CACHE_TTL_MS. Concurrent requests for the same key
 * share one computation. `key` must already contain everything the
 * computation reads that the version and stamp don't cover. The value is
 * shared between requests: callers must not mutate it.
 */
export async function cachedJudgingAggregate<T>(params: { kind: string; eventId: string; key: string; compute: () => Promise<T> }): Promise<T> {
  const current = state();
  let version: string;
  let stamp: string;
  try {
    // The stamp first: a small event never touches Redis (nor waits on it while it is down).
    const read = await judgingDataStamp(params.eventId);
    if (read.projects < current.minProjects) {
      current.stats.bypassed += 1;
      return params.compute();
    }
    stamp = read.stamp;
    version = await versionStore().read(params.eventId);
  } catch {
    current.stats.bypassed += 1;
    return params.compute();
  }
  const fullKey = [params.kind, params.eventId, version, stamp, params.key].join("\u0000");
  const now = Date.now();
  const found = current.entries.get(fullKey);
  if (found && found.expiresAt > now) {
    current.stats.hits += 1;
    // Most recently used last, so eviction drops the oldest.
    current.entries.delete(fullKey);
    current.entries.set(fullKey, found);
    return found.promise as Promise<T>;
  }
  current.stats.misses += 1;
  // Older entries of this aggregate can never be read again.
  for (const [key, entry] of current.entries) {
    if (entry.kind === params.kind && entry.eventId === params.eventId) current.entries.delete(key);
  }
  const promise = params.compute().then(freezeShared);
  const entry: Entry = { kind: params.kind, eventId: params.eventId, expiresAt: now + JUDGING_CACHE_TTL_MS, promise };
  current.entries.set(fullKey, entry);
  while (current.entries.size > JUDGING_CACHE_MAX_ENTRIES) {
    const oldest = current.entries.keys().next().value;
    if (oldest === undefined) break;
    current.entries.delete(oldest);
  }
  // A failed computation is not kept.
  promise.catch(() => {
    if (current.entries.get(fullKey) === entry) current.entries.delete(fullKey);
  });
  return promise;
}

/** Hits, misses and bypasses since the last reset (tests and the perf measurement). */
export function judgingCacheStats(): { hits: number; misses: number; bypassed: number; entries: number } {
  const current = state();
  return { ...current.stats, entries: current.entries.size };
}

/**
 * Tests: forget every entry and counter, optionally use another version
 * store, and set the project threshold (tests cache small events with 0).
 */
export function resetJudgingCache(store?: JudgingVersionStore | null, options: { minProjects?: number } = {}) {
  const current = state();
  current.entries.clear();
  current.localVersions.clear();
  current.stats = { hits: 0, misses: 0, bypassed: 0 };
  current.minProjects = options.minProjects ?? JUDGING_CACHE_MIN_PROJECTS;
  if (store !== undefined) current.store = store;
}
