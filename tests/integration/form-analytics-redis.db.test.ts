import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { formCounterStore, setFormCounterStoreForTests } from "@/lib/formAnalytics/store";

/*
 * The Redis counter store behind registration form counting
 * (lib/formAnalytics/store.ts), against a real Redis: signed step and
 * per-question counts per event-day, taken exactly once and put back after a
 * failed write. Skipped without REDIS_URL (CI provides one).
 */

const redisUrl = process.env.REDIS_URL?.trim() ?? "";
const run = /^rediss?:\/\//i.test(redisUrl) ? describe : describe.skip;

afterAll(() => setFormCounterStoreForTests(null));

run("Redis form counter store", () => {
  it("adds signed deltas across calls, hands an event-day out once and restores it", async () => {
    setFormCounterStoreForTests(null);
    const store = formCounterStore();
    const eventId = `redis${randomUUID().replace(/-/g, "")}`;
    const day = "2027-01-04";

    await store.add(day, eventId, { counts: { opened: 1, started: 1, abandoned: 1 }, fields: new Map([["dietary", { l: 1, x: 1, b: 0 }]]) });
    await store.add(day, eventId, { counts: { blocked: 1 }, fields: new Map([["@email", { l: 0, x: 0, b: 1 }]]) });
    await store.add(day, eventId, { counts: { abandoned: -1 }, fields: new Map([["dietary", { l: -1, x: 0, b: 0 }]]) });

    // Other runs may have left event-days in the shared queue; look for ours.
    const taken = await store.take(500);
    const pair = taken.find((entry) => entry.eventId === eventId);
    for (const other of taken.filter((entry) => entry.eventId !== eventId)) await store.restore(other);
    expect(pair).toMatchObject({ day, counts: { opened: 1, started: 1, blocked: 1, abandoned: 0, registered: 0 } });
    expect(Object.fromEntries(pair!.fields)).toEqual({ dietary: { l: 0, x: 1, b: 0 }, "@email": { l: 0, x: 0, b: 1 } });

    const again = await store.take(500);
    expect(again.find((entry) => entry.eventId === eventId)).toBeUndefined();
    for (const other of again) await store.restore(other);

    await store.restore(pair!);
    const restored = (await store.take(500)).find((entry) => entry.eventId === eventId);
    expect(restored).toMatchObject({ counts: { opened: 1, blocked: 1 } });
    expect(restored!.fields.get("@email")).toEqual({ l: 0, x: 0, b: 1 });
  });
});
