import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { counterStore, setCounterStoreForTests } from "@/lib/pageAnalytics/store";
import { sourceKey } from "@/lib/pageAnalytics/normalize";

/*
 * The Redis counter store behind page visit counting (lib/pageAnalytics/store.ts),
 * against a real Redis: counts, HyperLogLog visitors, sources and
 * registrations per event-day, taken exactly once and put back after a
 * failed write. Skipped without REDIS_URL (CI provides one).
 */

const redisUrl = process.env.REDIS_URL?.trim() ?? "";
const run = /^rediss?:\/\//i.test(redisUrl) ? describe : describe.skip;

afterAll(() => setCounterStoreForTests(null));

run("Redis counter store", () => {
  it("adds up an event-day across calls, hands it out once and restores it", async () => {
    setCounterStoreForTests(null);
    const store = counterStore();
    const eventId = `redis${randomUUID().replace(/-/g, "")}`;
    const day = "2027-01-04";
    const source = { source: "newsletter", medium: "email", campaign: "" };

    expect(await store.dailySalt(day)).toMatch(/^[0-9a-f]{64}$/);
    expect(await store.dailySalt(day)).toBe(await store.dailySalt(day));
    await store.addView(day, eventId, { mobile: true, visitorHash: "a", source });
    await store.addView(day, eventId, { mobile: false, visitorHash: "a", source: null });
    await store.addView(day, eventId, { mobile: false, visitorHash: "b", source });
    await store.addRegistration(day, eventId, source);
    await store.addShortLinkVisit(day, eventId);

    // Other runs may have left event-days in the shared queue; look for ours.
    const taken = await store.take(500);
    const pair = taken.find((entry) => entry.eventId === eventId);
    for (const other of taken.filter((entry) => entry.eventId !== eventId)) await store.restore(other);
    expect(pair).toMatchObject({ day, counts: { views: 3, mobile: 1, short: 1 }, visitors: 2 });
    expect(pair!.sources.get(sourceKey(source))).toEqual({ views: 2, registrations: 1 });

    const again = await store.take(500);
    expect(again.find((entry) => entry.eventId === eventId)).toBeUndefined();
    for (const other of again) await store.restore(other);

    await store.restore(pair!);
    const restored = (await store.take(500)).find((entry) => entry.eventId === eventId);
    expect(restored).toMatchObject({ counts: { views: 3, mobile: 1, short: 1 } });
    expect(restored!.sources.get(sourceKey(source))).toEqual({ views: 2, registrations: 1 });
  });

  it("keeps an event group's counters in their own keys and queue, taken once and restored", async () => {
    setCounterStoreForTests(null);
    const store = counterStore();
    const id = `redis${randomUUID().replace(/-/g, "")}`;
    const day = "2027-01-04";
    const group = { kind: "group" as const, id };
    const source = { source: "poster", medium: "print", campaign: "" };
    await store.addView(day, group, { mobile: true, visitorHash: "a", source });
    await store.addView(day, group, { mobile: false, visitorHash: "b", source: null });
    await store.addShortLinkVisit(day, group);
    await store.addRegistration(day, group, source);
    // The same id as an event is a different counter.
    await store.addView(day, id, { mobile: false, visitorHash: "a", source: null });

    const taken = await store.take(500);
    const mine = taken.filter((entry) => entry.groupId === id || entry.eventId === id);
    for (const other of taken.filter((entry) => !mine.includes(entry))) await store.restore(other);
    expect(mine).toHaveLength(2);
    const groupPair = mine.find((entry) => entry.kind === "group");
    expect(groupPair).toMatchObject({ day, groupId: id, counts: { views: 2, mobile: 1, short: 1 }, visitors: 2 });
    expect(groupPair!.sources.get(sourceKey(source))).toEqual({ views: 1, registrations: 1 });
    expect(mine.find((entry) => entry.kind === "event")).toMatchObject({ eventId: id, counts: { views: 1, mobile: 0, short: 0 }, visitors: 1 });

    await store.restore(groupPair!);
    const again = await store.take(500);
    const restored = again.find((entry) => entry.groupId === id);
    for (const other of again.filter((entry) => entry !== restored)) await store.restore(other);
    expect(restored).toMatchObject({ kind: "group", counts: { views: 2, mobile: 1, short: 1 } });
  });
});
