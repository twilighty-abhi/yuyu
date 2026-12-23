import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Page visits on event group pages (docs/EVENT_GROUPS.md, "Page visits")
 * against PostgreSQL: POST /api/visits with a group id (`g`) counts views of
 * a published group's page only, with the same refusals as event pages; a
 * group short link visit is counted at the redirect; a new booking is
 * credited once to how the visit began; owners and admins are never counted;
 * the counts land in their own tables, are read back for the group page and
 * organisation analytics, and go with the group when it is deleted.
 */

process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const pending = vi.hoisted(() => ({ tasks: [] as Promise<unknown>[], headers: new Headers() }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
}));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
  isRegistrationRateLimited: async () => false,
  isGroupBookingRateLimited: async () => false,
  isPassManageLinkRateLimited: async () => false,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => pending.headers }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    pending.tasks.push(Promise.resolve(task()));
  },
}));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import { POST as visitPost } from "@/app/api/visits/route";
import { bookGroupPassesAction } from "@/app/actions/group-passes";
import { flushPageAnalytics } from "@/lib/pageAnalytics/flush";
import { memoryStore, setCounterStoreForTests } from "@/lib/pageAnalytics/store";
import { invalidatePageAnalyticsCache, recordGroupRegistrationSource, recordGroupShortLinkVisit, recordPageView } from "@/lib/pageAnalytics/record";
import { groupIdsOfEvents, loadGroupPageVisits, loadOrgPageVisits } from "@/lib/pageAnalytics/read";
import { resolveShortLinkSegment } from "@/lib/shortLinkResolve";
import { loadGroupPageForViewer } from "@/lib/groupPageViewer";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";

const ORIGIN = "https://yuyu.test";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
let orgId = "";
let orgSlug = "";
let ownerId = "";
let adminId = "";
let memberId = "";
let counter = 0;
const startedAt = new Date();

async function makeGroup(options: { isPublished?: boolean; shortCode?: string } = {}) {
  counter += 1;
  const group = await prisma.eventGroup.create({
    data: {
      organisationId: orgId,
      title: `Visits weekend ${counter}`,
      slug: `visits-weekend-${counter}`,
      startDateTime: new Date("2035-03-01T00:00:00.000Z"),
      endDateTime: new Date("2035-03-05T00:00:00.000Z"),
      timezone: "UTC",
      isPublished: options.isPublished ?? true,
      shortCode: options.shortCode ?? null,
    },
  });
  return group;
}

async function makeEvent(group: EventGroup | null, role: EventGroupRole = EventGroupRole.ACTIVITY) {
  counter += 1;
  return prisma.event.create({
    data: {
      organisationId: orgId,
      title: `Session ${counter}`,
      slug: `session-${suffix}-${counter}`,
      startDateTime: new Date("2035-03-02T10:00:00.000Z"),
      endDateTime: new Date("2035-03-02T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      eventGroupId: group?.id ?? null,
      groupRole: group ? role : null,
      page: { create: { isPublished: true } },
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

const daily = (groupId: string) => prisma.eventGroupPageDailyStat.findMany({ where: { groupId } });
const sources = (groupId: string) => prisma.eventGroupTrafficSource.findMany({ where: { groupId }, orderBy: [{ source: "asc" }, { medium: "asc" }] });

beforeAll(async () => {
  orgSlug = `group-visits-${suffix}`;
  orgId = (await prisma.organisation.create({ data: { name: "Group visits org", slug: orgSlug } })).id;
  const user = (role: MembershipRole) =>
    prisma.user.create({ data: { email: `group-visits-${role.toLowerCase()}-${suffix}@example.test`, name: role, memberships: { create: { organisationId: orgId, role } } } });
  [ownerId, adminId, memberId] = await Promise.all([user(MembershipRole.OWNER), user(MembershipRole.ADMIN), user(MembershipRole.MEMBER)]).then((users) => users.map((entry) => entry.id));
});

beforeEach(async () => {
  setCounterStoreForTests(memoryStore());
  pending.headers = new Headers({ "user-agent": BROWSER, "x-real-ip": "203.0.113.50" });
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID }, update: { pageAnalyticsEnabled: true } });
  invalidatePageAnalyticsCache();
});

afterAll(async () => {
  setCounterStoreForTests(null);
  await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: true } }).catch(() => undefined);
  await prisma.organisation.deleteMany({ where: { id: orgId } });
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, adminId, memberId].filter(Boolean) } } });
  await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
  await prisma.$disconnect();
});

describe("POST /api/visits with a group id", () => {
  it("counts views, visitors, phones and entry sources of a published group page in the group tables", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    await expectEmpty204(await visit({ g: group.id, h: "l.instagram.com" }));
    await expectEmpty204(await visit({ g: group.id, i: true }));
    await expectEmpty204(await visit({ g: group.id, s: "Poster", m: "Print", c: "Campus Wall" }, { "user-agent": PHONE, "x-real-ip": "203.0.113.11" }));
    await expectEmpty204(await visit({ g: group.id, h: "yuyu.test" }, { "x-real-ip": "203.0.113.12" }));

    expect(await flush()).toMatchObject({ eventDays: 1, views: 4, failed: 0 });
    expect((await daily(group.id))[0]).toMatchObject({ views: 4, visitors: 3, mobileViews: 1, shortLinkVisits: 0 });
    expect((await sources(group.id)).map((row) => [row.source, row.medium, row.campaign, row.views])).toEqual([
      ["", "", "", 1],
      ["instagram.com", "", "", 1],
      ["poster", "print", "campus-wall", 1],
    ]);
    // Nothing is added to the group's events: the group page has its own counts.
    expect(await prisma.eventPageDailyStat.findMany({ where: { eventId: event.id } })).toEqual([]);
    expect(await prisma.eventTrafficSource.findMany({ where: { eventId: event.id } })).toEqual([]);

    expect(await flush()).toMatchObject({ eventDays: 0, views: 0 });
    expect((await daily(group.id))[0]).toMatchObject({ views: 4 });
  });

  it("answers the same empty 204 without counting an unpublished group, an unknown id, opted-out visitors, crawlers or malformed bodies", async () => {
    const live = await makeGroup();
    const hidden = await makeGroup({ isPublished: false });
    const event = await makeEvent(live);
    const refused: Array<[unknown, Record<string, string>]> = [
      [{ g: hidden.id }, {}],
      [{ g: `unknown${suffix}abcdefgh` }, {}],
      [{ g: event.id }, {}],
      [{ g: live.id }, { dnt: "1" }],
      [{ g: live.id }, { "sec-gpc": "1" }],
      [{ g: live.id }, { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" }],
      [{ g: live.id }, { "sec-fetch-site": "cross-site" }],
      [{ g: live.id }, { origin: "https://evil.example" }],
      [{ g: live.id, e: event.id }, {}],
      [{ g: live.id, extra: "field" }, {}],
      [{ g: "Not An Id" }, {}],
    ];
    for (const [body, headers] of refused) await expectEmpty204(await visit(body, headers));
    await flush();
    for (const group of [live, hidden]) {
      expect(await daily(group.id)).toEqual([]);
      expect(await sources(group.id)).toEqual([]);
    }
    expect(await prisma.eventPageDailyStat.findMany({ where: { eventId: event.id } })).toEqual([]);
  });

  it("stops counting a group once it is unpublished, and while the super-admin setting is off", async () => {
    const group = await makeGroup();
    await prisma.eventGroup.update({ where: { id: group.id }, data: { isPublished: false } });
    invalidatePageAnalyticsCache();
    expect(await recordPageView({ g: group.id }, new Headers({ "user-agent": BROWSER }))).toBe(false);

    await prisma.eventGroup.update({ where: { id: group.id }, data: { isPublished: true } });
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: false } });
    invalidatePageAnalyticsCache();
    await expectEmpty204(await visit({ g: group.id }));
    await recordGroupShortLinkVisit({ orgSlug, groupSlug: group.slug }, new Headers({ "user-agent": BROWSER }));
    await flush();
    expect(await daily(group.id)).toEqual([]);
  });

  it("salts visitors per page, so one person on a group and on one of its events counts once on each", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const headers = new Headers({ "user-agent": BROWSER, "x-real-ip": "203.0.113.20" });
    const when = new Date(Date.UTC(2027, 0, 4, 10));
    for (const body of [{ g: group.id }, { g: group.id }, { e: event.id }]) expect(await recordPageView(body, headers, when)).toBe(true);
    await flush();
    expect((await daily(group.id)).map((row) => [row.views, row.visitors])).toEqual([[2, 1]]);
    expect((await prisma.eventPageDailyStat.findMany({ where: { eventId: event.id } })).map((row) => [row.views, row.visitors])).toEqual([[1, 1]]);
  });

  it("adds a group's sources past 50 a day to other", async () => {
    const group = await makeGroup();
    for (let index = 0; index < 53; index += 1) await visit({ g: group.id, s: `poster-${index}` }, { "x-real-ip": `198.51.100.${index}` });
    await flush();
    const rows = await sources(group.id);
    expect(rows).toHaveLength(51);
    expect(rows.find((row) => row.source === "other")?.views).toBe(3);
  });
});

describe("group short links", () => {
  it("counts a visit through a published group's short link at the redirect, never an unpublished one's", async () => {
    const code = `Gv${suffix.slice(0, 5)}`;
    const hiddenCode = `Gh${suffix.slice(0, 5)}`;
    const group = await makeGroup({ shortCode: code });
    const hidden = await makeGroup({ isPublished: false, shortCode: hiddenCode });
    expect(await resolveShortLinkSegment(code)).toBe(`/${orgSlug}/g/${group.slug}`);
    expect(await resolveShortLinkSegment(hiddenCode)).toBeNull();
    await recordGroupShortLinkVisit({ orgSlug, groupSlug: hidden.slug }, new Headers({ "user-agent": BROWSER }));
    // A link preview bot is not counted.
    await recordGroupShortLinkVisit({ orgSlug, groupSlug: group.slug }, new Headers({ "user-agent": "facebookexternalhit/1.1" }));
    await flush();
    expect((await daily(group.id))[0]).toMatchObject({ views: 0, shortLinkVisits: 1 });
    expect(await daily(hidden.id)).toEqual([]);
  });
});

describe("group bookings", () => {
  it("credits a new booking once to how the visit began, whatever the number of people or events", async () => {
    const group = await makeGroup();
    const first = await makeEvent(group, EventGroupRole.MAIN_ENTRY);
    const second = await makeEvent(group);
    await visit({ g: group.id, s: "poster", m: "print" });
    const contactEmail = `group-visitor-${suffix}@example.test`;
    const book = (extra: Record<string, unknown>, email = contactEmail) =>
      bookGroupPassesAction({ orgSlug, groupSlug: group.slug, contactName: "Asha Visitor", contactEmail: email, people: [{ name: "Asha Visitor", eventIds: [first.id, second.id], answers: {} }], ...extra });

    const created = await book({ visit: { s: "Poster", m: "print" } });
    expect(created).toMatchObject({ ok: true, data: { kind: "created" } });
    // The same address again finds the existing booking: nothing more is credited.
    expect(await book({ visit: { s: "Poster", m: "print" } })).toMatchObject({ ok: true, data: { kind: "existing" } });
    // A malformed visit is ignored and the booking still works.
    expect(await book({ visit: { s: 42, extra: true } }, `group-visitor-2-${suffix}@example.test`)).toMatchObject({ ok: true, data: { kind: "created" } });
    // Do Not Track on the booking request: not credited.
    pending.headers = new Headers({ "user-agent": BROWSER, dnt: "1" });
    expect(await book({ visit: { s: "poster", m: "print" } }, `group-visitor-3-${suffix}@example.test`)).toMatchObject({ ok: true, data: { kind: "created" } });
    await flush();

    expect((await sources(group.id)).map((row) => [row.source, row.medium, row.views, row.registrations])).toEqual([["poster", "print", 1, 1]]);
    for (const event of [first, second]) expect(await prisma.eventTrafficSource.findMany({ where: { eventId: event.id } })).toEqual([]);

    const visits = await loadGroupPageVisits(group.id, new Date());
    expect(visits).toMatchObject({ views: 1, visitors: 1, entries: 1, registrations: 1, shortLinkVisits: 0 });
    expect(visits!.days).toHaveLength(30);
    expect(visits!.sources[0]).toMatchObject({ label: "poster", views: 1, registrations: 1 });
    expect(JSON.stringify(visits)).not.toContain("example.test");
  });

  it("never credits a booking on an unpublished group (an owner's preview)", async () => {
    const group = await makeGroup({ isPublished: false });
    const event = await makeEvent(group, EventGroupRole.MAIN_ENTRY);
    // An owner's preview booking never sends a visit (no beacon on a preview), and the credit itself checks the group is published.
    await recordGroupRegistrationSource({ orgSlug, groupSlug: group.slug }, { s: "poster" }, new Headers({ "user-agent": BROWSER }));
    await flush();
    expect(await sources(group.id)).toEqual([]);
    expect(await prisma.eventTrafficSource.findMany({ where: { eventId: event.id } })).toEqual([]);
  });
});

describe("who is counted on the group page", () => {
  it("never counts owners and admins, published or not, and counts everyone else on a published group", async () => {
    const group = await makeGroup();
    const hidden = await makeGroup({ isPublished: false });
    await makeEvent(group);
    await makeEvent(hidden);
    expect(await loadGroupPageForViewer(orgSlug, group.slug, null)).toMatchObject({ preview: false, countVisit: true });
    expect(await loadGroupPageForViewer(orgSlug, group.slug, memberId)).toMatchObject({ preview: false, countVisit: true });
    expect(await loadGroupPageForViewer(orgSlug, group.slug, ownerId)).toMatchObject({ preview: false, countVisit: false });
    expect(await loadGroupPageForViewer(orgSlug, group.slug, adminId)).toMatchObject({ preview: false, countVisit: false });
    expect(await loadGroupPageForViewer(orgSlug, hidden.slug, ownerId)).toMatchObject({ preview: true, countVisit: false });
    expect(await loadGroupPageForViewer(orgSlug, hidden.slug, memberId)).toBeNull();
    expect(await loadGroupPageForViewer(orgSlug, hidden.slug, null)).toBeNull();
  });
});

describe("reading and deleting", () => {
  it("adds group pages to organisation analytics for the groups of the events in the period", async () => {
    const group = await makeGroup();
    const grouped = await makeEvent(group);
    const plain = await makeEvent(null);
    await visit({ g: group.id, s: "poster" });
    await visit({ e: plain.id, s: "poster" }, { "x-real-ip": "203.0.113.41" });
    await visit({ e: plain.id, h: "news.ycombinator.com" }, { "x-real-ip": "203.0.113.42" });
    await flush();

    expect(await groupIdsOfEvents(orgId, [grouped.id, plain.id])).toEqual([group.id]);
    expect(await groupIdsOfEvents(orgId, [plain.id])).toEqual([]);
    // Another organisation's id never resolves a group of this one.
    expect(await groupIdsOfEvents(`other${suffix}`, [grouped.id])).toEqual([]);

    const now = new Date();
    const withGroups = await loadOrgPageVisits([grouped.id, plain.id], now, [group.id]);
    expect(withGroups).toMatchObject({ views: 3, entries: 3 });
    expect(withGroups!.sources.map((row) => [row.label, row.views])).toEqual([
      ["poster", 2],
      ["news.ycombinator.com", 1],
    ]);
    expect(withGroups!.days.at(-1)).toMatchObject({ views: 3 });
    expect(await loadOrgPageVisits([grouped.id, plain.id], now)).toMatchObject({ views: 2, entries: 2 });
    expect(await loadGroupPageVisits((await makeGroup()).id, now)).toBeNull();
  });

  it("drops a deleted group's pending counts and deletes its stored counts with it", async () => {
    const gone = await makeGroup();
    await visit({ g: gone.id, s: "gone" });
    await prisma.eventGroup.delete({ where: { id: gone.id } });
    expect(await flush()).toMatchObject({ failed: 0 });
    expect(await daily(gone.id)).toEqual([]);

    const group = await makeGroup();
    await visit({ g: group.id, s: "poster" });
    await flush();
    expect(await daily(group.id)).toHaveLength(1);
    expect(await sources(group.id)).toHaveLength(1);
    await prisma.eventGroup.delete({ where: { id: group.id } });
    expect(await daily(group.id)).toEqual([]);
    expect(await sources(group.id)).toEqual([]);
  });
});
