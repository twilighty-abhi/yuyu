import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The judging aggregate cache (lib/judgingCache.ts, docs/PERFORMANCE.md):
 * keys, the shared version, the data stamp, expiry, sharing of one
 * computation, and what happens when the version can't be read. The
 * PostgreSQL behaviour of every write path is in
 * tests/integration/judging-aggregate-cache.db.test.ts.
 */

const db = vi.hoisted(() => ({ stamp: { submissions: "3:100", teams: "1:50" } as { submissions: string; teams: string }, calls: 0 }));
vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: async () => {
      db.calls += 1;
      return [db.stamp];
    },
  },
}));

import {
  JUDGING_CACHE_MAX_ENTRIES,
  JUDGING_CACHE_MIN_PROJECTS,
  JUDGING_CACHE_TTL_MS,
  cachedJudgingAggregate,
  invalidateJudgingAggregates,
  judgingCacheStats,
  judgingKeyDigest,
  resetJudgingCache,
  type JudgingVersionStore,
} from "@/lib/judgingCache";

/** A shared version store like Redis, observable and breakable. */
function fakeStore() {
  const versions = new Map<string, number>();
  const store = {
    failRead: false,
    failBump: false,
    async read(eventId: string) {
      if (store.failRead) throw new Error("down");
      return String(versions.get(eventId) ?? 0);
    },
    async bump(eventId: string) {
      if (store.failBump) throw new Error("down");
      versions.set(eventId, (versions.get(eventId) ?? 0) + 1);
    },
  };
  return store satisfies JudgingVersionStore;
}

function counter<T>(value: () => T) {
  const compute = vi.fn(async () => value());
  return compute;
}

let store: ReturnType<typeof fakeStore>;

beforeEach(() => {
  store = fakeStore();
  resetJudgingCache(store, { minProjects: 0 });
  db.stamp = { submissions: "300:100", teams: "1:50" };
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetJudgingCache(null);
});

describe("judging aggregate cache", () => {
  it("computes once and serves the same value until something changes", async () => {
    const compute = counter(() => ({ rows: [1, 2, 3] }));
    const first = await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e1", key: "k", compute });
    const second = await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(judgingCacheStats()).toMatchObject({ hits: 1, misses: 1, bypassed: 0, entries: 1 });
  });

  it("shares one computation between concurrent requests", async () => {
    let release!: (value: { n: number }) => void;
    const compute = vi.fn(() => new Promise<{ n: number }>((resolve) => (release = resolve)));
    const pending = [1, 2, 3].map(() => cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute }));
    await vi.waitFor(() => expect(compute).toHaveBeenCalledTimes(1));
    release({ n: 1 });
    const values = await Promise.all(pending);
    expect(new Set(values).size).toBe(1);
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it("freezes a shared value so a caller can't change it for everyone", async () => {
    const value = await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e1", key: "k", compute: async () => ({ rows: [{ rank: 1, averages: [{ average: 2 }] }], keys: ["a"], at: new Date(0), scores: new Map([["c", 1]]) }) });
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.rows)).toBe(true);
    expect(() => value.keys.push("b")).toThrow();
    expect(() => {
      (value.rows[0] as { rank: number }).rank = 2;
    }).toThrow();
    expect(Object.isFrozen(value.rows[0]!.averages[0])).toBe(true);
    // Dates and Maps keep working.
    expect(value.at.getTime()).toBe(0);
    expect(value.scores.get("c")).toBe(1);
  });

  it("keeps separate entries per kind, event and key", async () => {
    const compute = counter(() => ({}));
    await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e1", key: "k", compute });
    await cachedJudgingAggregate({ kind: "results:ZSCORE", eventId: "e1", key: "k", compute });
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e2", key: "k", compute });
    await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e1", key: "other settings", compute });
    expect(compute).toHaveBeenCalledTimes(5);
  });

  it("recomputes after a write bumps the event's version, and only for that event", async () => {
    const e1 = counter(() => ({}));
    const e2 = counter(() => ({}));
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute: e1 });
    await cachedJudgingAggregate({ kind: "progress", eventId: "e2", key: "k", compute: e2 });
    await invalidateJudgingAggregates("e1");
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute: e1 });
    await cachedJudgingAggregate({ kind: "progress", eventId: "e2", key: "k", compute: e2 });
    expect(e1).toHaveBeenCalledTimes(2);
    expect(e2).toHaveBeenCalledTimes(1);
  });

  it("sees a bump made by another replica (the version lives in the shared store)", async () => {
    const compute = counter(() => ({}));
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    // Another replica bumps the shared counter; this process's entries are untouched.
    await store.bump("e1");
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("recomputes when the projects or teams stamp changes, with no version bump", async () => {
    const compute = counter(() => ({}));
    await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e1", key: "k", compute });
    db.stamp = { submissions: "299:60", teams: "1:50" }; // a project removed with its registration
    await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e1", key: "k", compute });
    db.stamp = { submissions: "299:60", teams: "1:51" }; // a team renamed
    await cachedJudgingAggregate({ kind: "results:RAW", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(3);
  });

  it("expires entries after the TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const compute = counter(() => ({}));
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    vi.setSystemTime(Date.now() + JUDGING_CACHE_TTL_MS - 1);
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2);
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("leaves events with few projects uncached (they compute in milliseconds)", async () => {
    resetJudgingCache(store);
    const compute = counter(() => ({}));
    db.stamp = { submissions: `${JUDGING_CACHE_MIN_PROJECTS - 1}:100`, teams: "0:0" };
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(2);
    db.stamp = { submissions: `${JUDGING_CACHE_MIN_PROJECTS}:100`, teams: "0:0" };
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(3);
  });

  it("never reads the version for a small event, so a Redis outage can't slow it down", async () => {
    resetJudgingCache(store);
    const read = vi.spyOn(store, "read");
    db.stamp = { submissions: "5:100", teams: "0:0" };
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute: counter(() => ({})) });
    expect(read).not.toHaveBeenCalled();
  });

  it("computes without the cache when the version can't be read", async () => {
    const compute = counter(() => ({}));
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    store.failRead = true;
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(3);
    expect(judgingCacheStats().bypassed).toBe(2);
  });

  it("still drops this process's entries when the shared bump fails", async () => {
    const compute = counter(() => ({}));
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    store.failBump = true;
    await expect(invalidateJudgingAggregates("e1")).resolves.toBeUndefined();
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("does not keep a failed computation", async () => {
    const compute = vi.fn().mockRejectedValueOnce(new Error("db")).mockResolvedValue({ ok: true });
    await expect(cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute })).rejects.toThrow("db");
    await expect(cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "k", compute })).resolves.toEqual({ ok: true });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("keeps only the newest value per aggregate and a bounded number of entries", async () => {
    const compute = counter(() => ({}));
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "a", compute });
    await cachedJudgingAggregate({ kind: "progress", eventId: "e1", key: "b", compute });
    expect(judgingCacheStats().entries).toBe(1);
    for (let index = 0; index < JUDGING_CACHE_MAX_ENTRIES + 5; index += 1) {
      await cachedJudgingAggregate({ kind: "progress", eventId: `event-${index}`, key: "k", compute });
    }
    expect(judgingCacheStats().entries).toBe(JUDGING_CACHE_MAX_ENTRIES);
  });

  it("digests key parts stably and without exposing them", () => {
    const parts = [["judge-1", "Ada", "ada@example.test", "judge"]];
    expect(judgingKeyDigest(parts)).toBe(judgingKeyDigest(JSON.parse(JSON.stringify(parts))));
    expect(judgingKeyDigest(parts)).not.toContain("ada");
    expect(judgingKeyDigest([["judge-1", "Ada", "ada@example.test", "admin"]])).not.toBe(judgingKeyDigest(parts));
  });
});
