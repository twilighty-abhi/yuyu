import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, RegistrationFieldType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Registration form counting (docs/FEATURES.md, "Registration form") against
 * PostgreSQL: POST /api/form-events always answers an empty 204 and counts
 * only same-origin steps for live events, with question keys checked against
 * the live form; POST /api/rsvp counts how tracked requests end; the flush
 * adds signed counts exactly once and never below zero; keys are capped; and
 * the read model returns counts only.
 */

process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const pending = vi.hoisted(() => ({ tasks: [] as Promise<unknown>[], limited: false }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  registrationRateLimit: async () => (pending.limited ? { ok: false, message: "Too many registrations.", retryAfterSeconds: 60 } : { ok: true }),
}));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()), isActionRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    pending.tasks.push(Promise.resolve(task()));
  },
}));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import { POST as formEventPost } from "@/app/api/form-events/route";
import { POST as rsvpPost } from "@/app/api/rsvp/route";
import { flushFormAnalytics } from "@/lib/formAnalytics/flush";
import { memoryStore, setFormCounterStoreForTests } from "@/lib/formAnalytics/store";
import { invalidateFormAnalyticsCache } from "@/lib/formAnalytics/record";
import { loadEventFieldDropOff, loadEventFormFunnel, loadOrgFormFunnel } from "@/lib/formAnalytics/read";
import { invalidatePageAnalyticsCache } from "@/lib/pageAnalytics/record";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { MAX_FIELD_KEYS_PER_DAY } from "@/lib/formAnalytics/normalize";

const ORIGIN = "https://yuyu.test";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
let orgId = "";
let orgSlug = "";
let counter = 0;

async function makeEvent(overrides: { status?: EventStatus; released?: boolean; ended?: boolean; questions?: string[] } = {}) {
  counter += 1;
  const start = overrides.ended ? new Date(Date.now() - 7 * 86_400_000) : new Date(Date.now() + 7 * 86_400_000);
  const questions = overrides.questions ?? ["dietary", "company"];
  return prisma.event.create({
    data: {
      organisationId: orgId,
      title: `Form ${counter}`,
      slug: `form-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3_600_000),
      timezone: "UTC",
      status: overrides.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: overrides.released ?? true } },
      registrationForm: {
        create: { fields: { create: questions.map((key, index) => ({ key, label: `Question ${key}`, type: RegistrationFieldType.TEXT, sortOrder: index })) } },
      },
    },
  });
}

function step(body: unknown, headers: Record<string, string> = {}) {
  return formEventPost(
    new Request(`${ORIGIN}/api/form-events`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": BROWSER, "x-real-ip": "203.0.113.10", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

function register(event: { slug: string }, email: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return rsvpPost(
    new Request(`${ORIGIN}/api/rsvp`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": BROWSER, "x-real-ip": "203.0.113.30", ...headers },
      body: JSON.stringify({ orgSlug, eventSlug: event.slug, guestEmail: email, name: "Form Guest", answers: {}, ...extra }),
    }),
  );
}

async function expectEmpty204(response: Response) {
  expect(response.status).toBe(204);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(await response.text()).toBe("");
}

async function flush() {
  await Promise.all(pending.tasks.splice(0));
  return flushFormAnalytics();
}

const daily = (eventId: string) => prisma.eventFormDailyStat.findMany({ where: { eventId } });
const fields = async (eventId: string) =>
  Object.fromEntries((await prisma.eventFormFieldDailyStat.findMany({ where: { eventId } })).map((row) => [row.fieldKey, [row.lastTouched, row.furthest, row.blocked]]));

beforeAll(async () => {
  orgSlug = `form-${suffix}`;
  orgId = (await prisma.organisation.create({ data: { name: "Form org", slug: orgSlug } })).id;
});

beforeEach(async () => {
  pending.limited = false;
  setFormCounterStoreForTests(memoryStore());
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID }, update: { pageAnalyticsEnabled: true } });
  invalidatePageAnalyticsCache();
  invalidateFormAnalyticsCache();
});

afterAll(async () => {
  setFormCounterStoreForTests(null);
  await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: true } }).catch(() => undefined);
  await prisma.event.deleteMany({ where: { organisationId: orgId } });
  await prisma.organisation.deleteMany({ where: { id: orgId } });
  await prisma.$disconnect();
});

describe("POST /api/form-events", () => {
  it("counts each step, the questions that needed a fix, and where people left, exactly once", async () => {
    const event = await makeEvent();
    const e = event.id;
    for (const body of [
      { e, k: "open" },
      { e, k: "open" },
      { e, k: "start" },
      { e, k: "blocked", v: ["b:name", "q:dietary", "q:not_on_form"], n: true },
      { e, k: "blocked", v: ["b:email"] },
      { e, k: "abandon", l: "q:dietary", x: "q:company" },
      // A second tab leaves at the name, then gets further and leaves again (a replacement).
      { e, k: "abandon", l: "b:name", x: "b:name" },
      { e, k: "abandon", l: "q:company", x: "q:company", p: { l: "b:name", x: "b:name" } },
    ]) {
      await expectEmpty204(await step(body));
    }
    expect(await flush()).toEqual({ eventDays: 1, failed: 0 });
    expect(await daily(e)).toEqual([expect.objectContaining({ opened: 2, started: 1, blocked: 1, abandoned: 2, submitted: 0 })]);
    expect(await fields(e)).toEqual({ "@name": [0, 0, 1], "@email": [0, 0, 1], dietary: [1, 0, 1], company: [1, 2, 0] });

    // The first tab registers after all: its report is withdrawn.
    await expectEmpty204(await step({ e, k: "resume", p: { l: "q:dietary", x: "q:company" } }));
    expect(await flush()).toEqual({ eventDays: 1, failed: 0 });
    expect((await daily(e))[0]).toMatchObject({ abandoned: 1 });
    expect(await fields(e)).toMatchObject({ dietary: [0, 0, 1], company: [1, 1, 0] });

    // A second flush adds nothing.
    expect(await flush()).toEqual({ eventDays: 0, failed: 0 });
  });

  it("never takes a count below zero", async () => {
    const event = await makeEvent();
    await step({ e: event.id, k: "resume", p: { l: "q:dietary" } });
    await step({ e: event.id, k: "resume", p: { l: "q:dietary" } });
    await step({ e: event.id, k: "open" });
    await flush();
    expect((await daily(event.id))[0]).toMatchObject({ opened: 1, abandoned: 0 });
    // A withdrawal for a question with no row writes no row of zeros.
    expect(await fields(event.id)).toEqual({});
  });

  it("answers the same empty 204 without counting anything it must not count", async () => {
    const live = await makeEvent();
    const draft = await makeEvent({ status: EventStatus.DRAFT, released: false });
    const unreleased = await makeEvent({ released: false });
    const cancelled = await makeEvent({ status: EventStatus.CANCELLED });
    const refused: Array<[unknown, Record<string, string>]> = [
      [{ e: draft.id, k: "open" }, {}],
      [{ e: unreleased.id, k: "open" }, {}],
      [{ e: cancelled.id, k: "open" }, {}],
      [{ e: `unknown${suffix}abcdefgh`, k: "open" }, {}],
      [{ e: live.id, k: "open" }, { dnt: "1" }],
      [{ e: live.id, k: "open" }, { "sec-gpc": "1" }],
      [{ e: live.id, k: "open" }, { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" }],
      [{ e: live.id, k: "open" }, { "sec-fetch-site": "cross-site" }],
      [{ e: live.id, k: "open" }, { origin: "https://evil.example" }],
      [{ e: live.id, k: "open", answer: "Ada" }, {}],
      [{ e: live.id, k: "blocked", v: ["Ada Lovelace"] }, {}],
      [{ e: live.id, k: "submit" }, {}],
      [{ e: live.id, k: "blocked", v: ["q:" + "a".repeat(60)], n: true, pad: "x".repeat(1_100) }, {}],
      ["{not json", {}],
    ];
    for (const [body, headers] of refused) await expectEmpty204(await step(body, headers));
    // A key that is not on the live form is dropped; the step itself still counts.
    await expectEmpty204(await step({ e: live.id, k: "blocked", v: ["q:removed_question"], n: true }));

    await flush();
    for (const event of [draft, unreleased, cancelled]) expect(await daily(event.id)).toEqual([]);
    expect(await daily(live.id)).toEqual([expect.objectContaining({ opened: 0, blocked: 1 })]);
    expect(await fields(live.id)).toEqual({});
  });

  it("stops counting while the super-admin setting is off, and drops counts of an event deleted before the flush", async () => {
    const event = await makeEvent();
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: false } });
    invalidatePageAnalyticsCache();
    await expectEmpty204(await step({ e: event.id, k: "open" }));
    expect((await register(event, `off-${suffix}@example.test`, { funnel: true })).status).toBe(200);
    await flush();
    expect(await daily(event.id)).toEqual([]);

    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: true } });
    invalidatePageAnalyticsCache();
    const gone = await makeEvent();
    await step({ e: gone.id, k: "abandon", l: "q:dietary" });
    await prisma.event.delete({ where: { id: gone.id } });
    expect(await flush()).toMatchObject({ failed: 0 });
    expect(await daily(gone.id)).toEqual([]);
  });

  it("adds questions past the daily cap to @other", async () => {
    const keys = Array.from({ length: MAX_FIELD_KEYS_PER_DAY + 5 }, (_, index) => `q${index}`);
    const event = await makeEvent({ questions: keys });
    for (let index = 0; index < keys.length; index += 20) {
      await step({ e: event.id, k: "blocked", v: keys.slice(index, index + 20).map((key) => `q:${key}`), ...(index === 0 ? { n: true } : {}) });
    }
    await flush();
    const rows = await fields(event.id);
    expect(Object.keys(rows)).toHaveLength(MAX_FIELD_KEYS_PER_DAY + 1);
    expect(rows["@other"]).toEqual([0, 0, 5]);
  });
});

describe("POST /api/rsvp outcomes", () => {
  it("counts sent and how each tracked request ended, and nothing for untracked or opted-out requests", async () => {
    const event = await makeEvent();
    const email = `funnel-${suffix}@example.test`;
    expect((await register(event, email, { funnel: true }, { "user-agent": PHONE })).status).toBe(200);
    // The same address again: the answer looks the same, but it is not a new registration.
    expect((await register(event, email, { funnel: true })).status).toBe(200);
    // Without the flag, with Do Not Track, or from a series date: not counted.
    expect((await register(event, `plain-${suffix}@example.test`)).status).toBe(200);
    expect((await register(event, `dnt-${suffix}@example.test`, { funnel: true }, { dnt: "1" })).status).toBe(200);
    // A problem with the request itself.
    expect((await register(event, `bad-${suffix}@example.test`, { funnel: true, children: "nope" })).status).toBe(400);
    // Too many attempts: counted, because the event is already known (the requests above looked it up).
    await Promise.all(pending.tasks);
    pending.limited = true;
    expect((await register(event, `limited-${suffix}@example.test`, { funnel: true })).status).toBe(429);
    pending.limited = false;

    const ended = await makeEvent({ ended: true });
    expect((await register(ended, `late-${suffix}@example.test`, { funnel: true })).status).toBe(400);
    const draft = await makeEvent({ status: EventStatus.DRAFT, released: false });
    expect((await register(draft, `draft-${suffix}@example.test`, { funnel: true })).status).toBe(400);

    await flush();
    expect((await daily(event.id))[0]).toMatchObject({ submitted: 4, registered: 1, mobileRegistered: 1, existing: 1, refusedInvalid: 1, refusedLimited: 1, refusedClosed: 0 });
    expect((await daily(ended.id))[0]).toMatchObject({ submitted: 1, refusedClosed: 1 });
    expect(await daily(draft.id)).toEqual([]);
  });
});

describe("the dashboard read model", () => {
  it("reads the funnel and where people stop for an event, a date range and the organisation, as counts only", async () => {
    const event = await makeEvent();
    const other = await makeEvent();
    const e = event.id;
    for (let tab = 0; tab < 4; tab += 1) {
      await step({ e, k: "open" });
      await step({ e, k: "start" });
      await step({ e, k: "abandon", l: "q:company", x: "q:company" });
    }
    await step({ e, k: "blocked", v: ["b:email"], n: true });
    expect((await register(event, `reader-${suffix}@example.test`, { funnel: true })).status).toBe(200);
    for (let tab = 0; tab < 6; tab += 1) {
      await step({ e: other.id, k: "open" });
      await step({ e: other.id, k: "start" });
    }
    await flush();
    await prisma.eventPageDailyStat.create({ data: { eventId: e, day: new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`), views: 20 } });

    const now = new Date();
    const funnel = await loadEventFormFunnel(e, now);
    expect(funnel).toMatchObject({ views: 20, opened: 4, started: 4, submitted: 1, registered: 1, abandoned: 4, blocked: 1, completionRate: 25 });
    expect(funnel!.days).toHaveLength(30);
    expect(funnel!.days.at(-1)).toMatchObject({ started: 4, registered: 1, abandoned: 4 });
    const drop = await loadEventFieldDropOff(e, funnel!.abandoned);
    expect(drop.map((row) => [row.label, row.lastTouched, row.blocked])).toEqual([
      ["Question company", 4, 0],
      ["Other questions", 0, 1],
    ]);
    expect(JSON.stringify([funnel, drop])).not.toContain("example.test");
    expect(JSON.stringify([funnel, drop])).not.toContain("Form Guest");

    // A range before today holds nothing.
    const lastYear = { from: new Date("2025-01-01T00:00:00Z"), to: new Date("2025-01-31T00:00:00Z") };
    expect(await loadEventFormFunnel(e, now, lastYear)).toBeNull();
    expect(await loadEventFormFunnel((await makeEvent()).id, now)).toBeNull();

    const org = await loadOrgFormFunnel([e, other.id], now, { from: new Date(Date.now() - 86_400_000), to: now });
    expect(org).toMatchObject({ opened: 10, started: 10, registered: 1 });
    // Only events with at least five starts are listed by name.
    expect(org!.perEvent.map((row) => row.eventId)).toEqual([other.id]);
    expect(org!.otherEvents).toMatchObject({ events: 1, started: 4 });
  });
});
