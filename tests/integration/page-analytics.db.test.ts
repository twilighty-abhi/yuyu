import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Cookieless page visit counting (docs/FEATURES.md, "Page visits") against
 * PostgreSQL: POST /api/visits always answers an empty 204 and counts only
 * same-origin browser views of live events, never opted-out visitors,
 * crawlers or hidden events; the scheduler flush adds counts exactly once;
 * sources are normalised and capped; a registration is credited to the
 * visit that brought it; and the dashboard read model returns counts only.
 */

process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const pending = vi.hoisted(() => ({ tasks: [] as Promise<unknown>[] }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  registrationRateLimit: async () => ({ ok: true }),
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
import { POST as visitPost } from "@/app/api/visits/route";
import { POST as rsvpPost } from "@/app/api/rsvp/route";
import { flushPageAnalytics } from "@/lib/pageAnalytics/flush";
import { memoryStore, setCounterStoreForTests } from "@/lib/pageAnalytics/store";
import { invalidatePageAnalyticsCache, recordPageView, recordShortLinkVisit } from "@/lib/pageAnalytics/record";
import { loadEventPageVisits, loadOrgPageVisits } from "@/lib/pageAnalytics/read";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";

const ORIGIN = "https://yuyu.test";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
let orgId = "";
let orgSlug = "";
let counter = 0;

async function makeEvent(overrides: { status?: EventStatus; released?: boolean } = {}) {
  counter += 1;
  const start = new Date(Date.now() + 7 * 86_400_000);
  return prisma.event.create({
    data: {
      organisationId: orgId,
      title: `Visits ${counter}`,
      slug: `visits-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3_600_000),
      timezone: "UTC",
      status: overrides.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: overrides.released ?? true } },
    },
  });
}

function visit(body: unknown, headers: Record<string, string> = {}) {
  return visitPost(
    new Request(`${ORIGIN}/api/visits`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": BROWSER, "x-real-ip": "203.0.113.10", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

async function expectEmpty204(response: Response) {
  expect(response.status).toBe(204);
  expect(await response.text()).toBe("");
}

async function flush() {
  await Promise.all(pending.tasks.splice(0));
  return flushPageAnalytics();
}

const daily = (eventId: string) => prisma.eventPageDailyStat.findMany({ where: { eventId } });
const sources = (eventId: string) => prisma.eventTrafficSource.findMany({ where: { eventId }, orderBy: [{ source: "asc" }, { medium: "asc" }] });

beforeAll(async () => {
  orgSlug = `visits-${suffix}`;
  orgId = (await prisma.organisation.create({ data: { name: "Visits org", slug: orgSlug } })).id;
});

beforeEach(async () => {
  setCounterStoreForTests(memoryStore());
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID }, update: { pageAnalyticsEnabled: true } });
  invalidatePageAnalyticsCache();
});

afterAll(async () => {
  setCounterStoreForTests(null);
  await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: true } }).catch(() => undefined);
  await prisma.event.deleteMany({ where: { organisationId: orgId } });
  await prisma.organisation.deleteMany({ where: { id: orgId } });
  await prisma.$disconnect();
});

describe("POST /api/visits", () => {
  it("counts views, distinct visitors, phones and the entry source of a live event", async () => {
    const event = await makeEvent();
    await expectEmpty204(await visit({ e: event.id, h: "www.Instagram.com" }));
    // The same visitor moves to the programme page: a view, not a new entry or visitor.
    await expectEmpty204(await visit({ e: event.id, i: true }));
    // A second visitor on a phone, from a newsletter link.
    await expectEmpty204(await visit({ e: event.id, s: "Newsletter", m: "Email", c: "Spring 2027!" }, { "user-agent": PHONE, "x-real-ip": "203.0.113.11" }));
    // A direct visit, and a referrer on this site itself, are both "direct".
    await expectEmpty204(await visit({ e: event.id }, { "x-real-ip": "203.0.113.12" }));
    await expectEmpty204(await visit({ e: event.id, h: "yuyu.test" }, { "x-real-ip": "203.0.113.13" }));

    expect(await flush()).toMatchObject({ eventDays: 1, views: 5, failed: 0 });
    const [day] = await daily(event.id);
    expect(day).toMatchObject({ views: 5, visitors: 4, mobileViews: 1, shortLinkVisits: 0 });
    expect((await sources(event.id)).map((row) => [row.source, row.medium, row.campaign, row.views])).toEqual([
      ["", "", "", 2],
      ["instagram.com", "", "", 1],
      ["newsletter", "email", "spring-2027", 1],
    ]);

    // A second flush adds nothing: each count is added exactly once.
    expect(await flush()).toMatchObject({ eventDays: 0, views: 0 });
    expect((await daily(event.id))[0]).toMatchObject({ views: 5 });
  });

  it("answers the same empty 204 without counting anything it must not count", async () => {
    const live = await makeEvent();
    const draft = await makeEvent({ status: EventStatus.DRAFT, released: false });
    const unreleased = await makeEvent({ released: false });
    const cancelled = await makeEvent({ status: EventStatus.CANCELLED });
    const refused: Array<[unknown, Record<string, string>]> = [
      [{ e: draft.id }, {}],
      [{ e: unreleased.id }, {}],
      [{ e: cancelled.id }, {}],
      [{ e: `unknown${suffix}abcdefgh` }, {}],
      [{ e: live.id }, { dnt: "1" }],
      [{ e: live.id }, { "sec-gpc": "1" }],
      [{ e: live.id }, { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" }],
      [{ e: live.id }, { "user-agent": "curl/8.4.0" }],
      [{ e: live.id }, { "sec-fetch-site": "cross-site" }],
      [{ e: live.id }, { origin: "https://evil.example" }],
      [{ e: live.id, extra: "field" }, {}],
      [{ e: "Not An Id" }, {}],
      [{ e: live.id, h: "x".repeat(300) }, {}],
    ];
    for (const [body, headers] of refused) await expectEmpty204(await visit(body, headers));
    await expectEmpty204(await visitPost(new Request(`${ORIGIN}/api/visits`, { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": BROWSER }, body: "{not json" })));

    await flush();
    for (const event of [live, draft, unreleased, cancelled]) {
      expect(await daily(event.id)).toEqual([]);
      expect(await sources(event.id)).toEqual([]);
    }
  });

  it("stops counting while the super-admin setting is off", async () => {
    const event = await makeEvent();
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: false } });
    invalidatePageAnalyticsCache();
    await expectEmpty204(await visit({ e: event.id }));
    await recordShortLinkVisit(event.id, new Headers({ "user-agent": BROWSER }));
    await flush();
    expect(await daily(event.id)).toEqual([]);
  });
});

describe("visitors, days and limits", () => {
  it("salts visitor hashes per day, so the same person counts once on each day", async () => {
    const event = await makeEvent();
    const headers = new Headers({ "user-agent": BROWSER, "x-real-ip": "203.0.113.20" });
    const monday = new Date(Date.UTC(2027, 0, 4, 10));
    const tuesday = new Date(Date.UTC(2027, 0, 5, 10));
    for (const when of [monday, monday, tuesday]) expect(await recordPageView({ e: event.id }, headers, when)).toBe(true);
    await flush();
    const rows = await prisma.eventPageDailyStat.findMany({ where: { eventId: event.id }, orderBy: { day: "asc" } });
    expect(rows.map((row) => [row.day.toISOString().slice(0, 10), row.views, row.visitors])).toEqual([
      ["2027-01-04", 2, 1],
      ["2027-01-05", 1, 1],
    ]);
  });

  it("adds sources past 50 a day to other, and counts short link visits", async () => {
    const event = await makeEvent();
    for (let index = 0; index < 55; index += 1) await visit({ e: event.id, s: `campaign-${index}` }, { "x-real-ip": `198.51.100.${index}` });
    await recordShortLinkVisit(event.id, new Headers({ "user-agent": BROWSER }));
    await recordShortLinkVisit(event.id, new Headers({ "user-agent": "facebookexternalhit/1.1" }));
    await flush();
    const rows = await sources(event.id);
    expect(rows).toHaveLength(51);
    expect(rows.find((row) => row.source === "other")?.views).toBe(5);
    expect((await daily(event.id))[0]).toMatchObject({ views: 55, shortLinkVisits: 1 });
  });

  it("drops the counts of an event deleted before the flush", async () => {
    const event = await makeEvent();
    await visit({ e: event.id, s: "gone" });
    await prisma.event.delete({ where: { id: event.id } });
    expect(await flush()).toMatchObject({ failed: 0 });
    expect(await daily(event.id)).toEqual([]);
  });
});

describe("registrations and the dashboard", () => {
  it("credits a new registration to how the visit began, and reads counts back for the event and the organisation", async () => {
    const event = await makeEvent();
    const other = await makeEvent();
    await visit({ e: event.id, s: "newsletter", m: "email" });
    await visit({ e: other.id, h: "news.ycombinator.com" }, { "x-real-ip": "203.0.113.40" });
    const register = (email: string, extra: Record<string, unknown>) =>
      rsvpPost(
        new Request(`${ORIGIN}/api/rsvp`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": BROWSER, "x-real-ip": "203.0.113.30" },
          body: JSON.stringify({ orgSlug, eventSlug: event.slug, guestEmail: email, name: "Visitor Guest", answers: {}, ...extra }),
        }),
      );
    const email = `visit-guest-${suffix}@example.test`;
    expect((await register(email, { visit: { s: "Newsletter", m: "email" } })).status).toBe(200);
    // The same address again makes no new registration, so nothing more is credited.
    expect((await register(email, { visit: { s: "Newsletter", m: "email" } })).status).toBe(200);
    // A malformed visit is ignored; the registration itself still works.
    expect((await register(`visit-guest-2-${suffix}@example.test`, { visit: { s: 42, extra: true } })).status).toBe(200);
    await flush();

    expect((await sources(event.id)).map((row) => [row.source, row.medium, row.views, row.registrations])).toEqual([["newsletter", "email", 1, 1]]);

    const now = new Date();
    const visits = await loadEventPageVisits(event.id, now);
    expect(visits).toMatchObject({ views: 1, visitors: 1, entries: 1, registrations: 1, otherSources: null });
    expect(visits!.days).toHaveLength(30);
    expect(visits!.days.at(-1)).toMatchObject({ views: 1, visitors: 1 });
    expect(visits!.sources[0]).toMatchObject({ label: "newsletter", views: 1, registrations: 1 });
    expect(JSON.stringify(visits)).not.toContain("example.test");

    const org = await loadOrgPageVisits([event.id, other.id], now);
    expect(org).toMatchObject({ views: 2, entries: 2, registrations: 1 });
    expect(org!.sources.map((row) => row.label).sort()).toEqual(["news.ycombinator.com", "newsletter"]);
    expect(await loadEventPageVisits((await makeEvent()).id, now)).toBeNull();
  });
});
