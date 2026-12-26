import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Registration form counting on event group pages (docs/EVENT_GROUPS.md,
 * "Registration form") against PostgreSQL: POST /api/form-events with a group
 * id (`g`) always answers an empty 204 and counts only published groups, with
 * question keys checked against the group's current questions; the group
 * booking action strips `funnel` before anything reads the booking and counts
 * how each tracked request ended (a new booking apart from "already
 * registered", owners and admins never); the flush writes the group tables,
 * never the event tables; and the read model returns counts only.
 */

process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const pending = vi.hoisted(() => ({ tasks: [] as Promise<unknown>[], headers: new Headers(), userId: null as string | null, limited: false }));
vi.mock("@/lib/auth", () => ({ auth: async () => (pending.userId ? { user: { id: pending.userId } } : null) }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
}));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
  isRegistrationRateLimited: async () => (pending.limited ? "Too many attempts." : false),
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
import { POST as formEventPost } from "@/app/api/form-events/route";
import { bookGroupPassesAction } from "@/app/actions/group-passes";
import { flushFormAnalytics, flushGroupFormAnalytics } from "@/lib/formAnalytics/flush";
import { memoryStore, setFormCounterStoreForTests } from "@/lib/formAnalytics/store";
import { invalidateFormAnalyticsCache } from "@/lib/formAnalytics/record";
import { loadGroupFieldDropOff, loadGroupFormFunnel } from "@/lib/formAnalytics/read";
import { invalidatePageAnalyticsCache } from "@/lib/pageAnalytics/record";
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

async function makeGroup(options: { isPublished?: boolean; questions?: string[] } = {}) {
  counter += 1;
  const questions = options.questions ?? ["t_shirt", "school"];
  return prisma.eventGroup.create({
    data: {
      organisationId: orgId,
      title: `Science weekend ${counter}`,
      slug: `science-weekend-${counter}`,
      startDateTime: new Date("2035-03-01T00:00:00.000Z"),
      endDateTime: new Date("2035-03-05T00:00:00.000Z"),
      timezone: "UTC",
      isPublished: options.isPublished ?? true,
      // Created in reverse so the display order comes from sortOrder, not creation.
      fields: { create: questions.map((key, index) => ({ key, label: `Question ${key}`, type: RegistrationFieldType.TEXT, sortOrder: index })).reverse() },
    },
  });
}

async function makeEvent(group: EventGroup, role: EventGroupRole = EventGroupRole.MAIN_ENTRY) {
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
      eventGroupId: group.id,
      groupRole: role,
      page: { create: { isPublished: true } },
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

function book(group: EventGroup, eventIds: string[], email: string, extra: Record<string, unknown> = {}) {
  return bookGroupPassesAction({ orgSlug, groupSlug: group.slug, contactName: "Mira Tester", contactEmail: email, people: [{ name: "Mira Tester", eventIds, answers: {} }], ...extra });
}

async function expectEmpty204(response: Response) {
  expect(response.status).toBe(204);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(await response.text()).toBe("");
}

async function flush() {
  await Promise.all(pending.tasks.splice(0));
  return flushGroupFormAnalytics();
}

const daily = (groupId: string) => prisma.eventGroupFormDailyStat.findMany({ where: { groupId } });
const fields = async (groupId: string) =>
  Object.fromEntries((await prisma.eventGroupFormFieldDailyStat.findMany({ where: { groupId } })).map((row) => [row.fieldKey, [row.lastTouched, row.furthest, row.blocked]]));
const eventRows = async (eventIds: string[]) => [
  ...(await prisma.eventFormDailyStat.findMany({ where: { eventId: { in: eventIds } } })),
  ...(await prisma.eventFormFieldDailyStat.findMany({ where: { eventId: { in: eventIds } } })),
];

beforeAll(async () => {
  orgSlug = `group-form-${suffix}`;
  orgId = (await prisma.organisation.create({ data: { name: "Group form org", slug: orgSlug } })).id;
  const user = (role: MembershipRole) =>
    prisma.user.create({ data: { email: `group-form-${role.toLowerCase()}-${suffix}@example.test`, name: role, memberships: { create: { organisationId: orgId, role } } } });
  [ownerId, adminId, memberId] = await Promise.all([user(MembershipRole.OWNER), user(MembershipRole.ADMIN), user(MembershipRole.MEMBER)]).then((users) => users.map((entry) => entry.id));
});

beforeEach(async () => {
  pending.userId = null;
  pending.limited = false;
  pending.headers = new Headers({ "user-agent": BROWSER, "x-real-ip": "203.0.113.50" });
  setFormCounterStoreForTests(memoryStore());
  setFormCounterStoreForTests(memoryStore(), "group");
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID }, update: { pageAnalyticsEnabled: true } });
  invalidatePageAnalyticsCache();
  invalidateFormAnalyticsCache();
});

afterAll(async () => {
  setFormCounterStoreForTests(null);
  setFormCounterStoreForTests(null, "group");
  await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: true } }).catch(() => undefined);
  await prisma.organisation.deleteMany({ where: { id: orgId } });
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, adminId, memberId].filter(Boolean) } } });
  await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
  await prisma.$disconnect();
});

describe("POST /api/form-events with a group id", () => {
  it("counts each step and question of a published group's form in the group tables only", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const g = group.id;
    for (const body of [
      { g, k: "open" },
      { g, k: "open" },
      { g, k: "start" },
      { g, k: "blocked", v: ["b:events", "q:t_shirt", "b:children", "q:not_a_question"], n: true },
      { g, k: "blocked", v: ["b:phone"] },
      { g, k: "abandon", l: "q:school", x: "b:guardian" },
      { g, k: "abandon", l: "b:minor", x: "b:minor" },
      { g, k: "abandon", l: "q:t_shirt", x: "q:t_shirt", p: { l: "b:minor", x: "b:minor" } },
    ]) {
      await expectEmpty204(await step(body));
    }
    // The event store gets nothing: a group's steps never reach its events' tables.
    expect(await flushFormAnalytics()).toEqual({ eventDays: 0, failed: 0 });
    expect(await flush()).toEqual({ eventDays: 1, failed: 0 });
    expect(await daily(g)).toEqual([expect.objectContaining({ opened: 2, started: 1, blocked: 1, abandoned: 2, submitted: 0 })]);
    expect(await fields(g)).toEqual({ "@events": [0, 0, 1], t_shirt: [1, 1, 1], "@children": [0, 0, 1], "@phone": [0, 0, 1], school: [1, 0, 0], "@guardian": [0, 1, 0] });
    expect(await eventRows([event.id])).toEqual([]);

    // The first tab books after all: its report is withdrawn. A second flush adds nothing more.
    await expectEmpty204(await step({ g, k: "resume", p: { l: "q:school", x: "b:guardian" } }));
    expect(await flush()).toEqual({ eventDays: 1, failed: 0 });
    expect((await daily(g))[0]).toMatchObject({ abandoned: 1 });
    expect(await fields(g)).toMatchObject({ school: [0, 0, 0], "@guardian": [0, 0, 0] });
    expect(await flush()).toEqual({ eventDays: 0, failed: 0 });
  });

  it("answers the same empty 204 without counting an unpublished group, an unknown id, opted-out visitors, crawlers or malformed bodies", async () => {
    const live = await makeGroup();
    const hidden = await makeGroup({ isPublished: false });
    const event = await makeEvent(live);
    const refused: Array<[unknown, Record<string, string>]> = [
      [{ g: hidden.id, k: "open" }, {}],
      [{ g: `unknown${suffix}abcdefgh`, k: "open" }, {}],
      // An event's id is not a group, and a group's id is not an event.
      [{ g: event.id, k: "open" }, {}],
      [{ e: live.id, k: "open" }, {}],
      [{ g: live.id, e: event.id, k: "open" }, {}],
      [{ g: live.id, k: "open" }, { dnt: "1" }],
      [{ g: live.id, k: "open" }, { "sec-gpc": "1" }],
      [{ g: live.id, k: "open" }, { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" }],
      [{ g: live.id, k: "open" }, { "sec-fetch-site": "cross-site" }],
      [{ g: live.id, k: "open" }, { origin: "https://evil.example" }],
      [{ g: live.id, k: "open", name: "Mira" }, {}],
      [{ g: live.id, k: "blocked", v: ["Mira Tester"] }, {}],
      [{ g: live.id, k: "blocked", v: ["q:child name"] }, {}],
      [{ g: live.id, k: "submit" }, {}],
      ["{not json", {}],
    ];
    for (const [body, headers] of refused) await expectEmpty204(await step(body, headers));
    // A key that is not one of the group's questions is dropped; the step itself still counts.
    await expectEmpty204(await step({ g: live.id, k: "blocked", v: ["q:removed_question", "q:dietary"], n: true }));

    expect(await flushFormAnalytics()).toEqual({ eventDays: 0, failed: 0 });
    await flush();
    expect(await daily(hidden.id)).toEqual([]);
    expect(await daily(live.id)).toEqual([expect.objectContaining({ opened: 0, blocked: 1 })]);
    expect(await fields(live.id)).toEqual({});
    expect(await eventRows([event.id])).toEqual([]);
  });

  it("stops counting while the super-admin setting is off, and drops counts of a group deleted before the flush", async () => {
    const group = await makeGroup();
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: false } });
    invalidatePageAnalyticsCache();
    await expectEmpty204(await step({ g: group.id, k: "open" }));
    await flush();
    expect(await daily(group.id)).toEqual([]);

    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: true } });
    invalidatePageAnalyticsCache();
    const gone = await makeGroup();
    await step({ g: gone.id, k: "abandon", l: "q:t_shirt" });
    await prisma.eventGroup.delete({ where: { id: gone.id } });
    expect(await flush()).toMatchObject({ failed: 0 });
    expect(await daily(gone.id)).toEqual([]);
    expect(await fields(gone.id)).toEqual({});
  });
});

describe("group booking outcomes", () => {
  it("strips the tracking flag before the booking, and counts sent, new bookings and already registered apart", async () => {
    const group = await makeGroup();
    const first = await makeEvent(group);
    const second = await makeEvent(group, EventGroupRole.ACTIVITY);
    const email = `group-form-${suffix}@example.test`;

    pending.headers = new Headers({ "user-agent": PHONE, "x-real-ip": "203.0.113.51" });
    expect(await book(group, [first.id, second.id], email, { funnel: true })).toMatchObject({ ok: true, data: { kind: "created" } });
    pending.headers = new Headers({ "user-agent": BROWSER, "x-real-ip": "203.0.113.50" });
    // The same address again: "already registered", not a new booking.
    expect(await book(group, [first.id], email, { funnel: true })).toMatchObject({ ok: true, data: { kind: "existing" } });
    // A bad tracking value never blocks or changes a booking, and is not counted.
    expect(await book(group, [first.id], `bad-flag-${suffix}@example.test`, { funnel: "true" })).toMatchObject({ ok: true, data: { kind: "created" } });
    expect(await book(group, [first.id], `bad-flag-2-${suffix}@example.test`, { funnel: { k: "open", note: "x".repeat(500) } })).toMatchObject({ ok: true, data: { kind: "created" } });
    // Without the flag: not counted.
    expect(await book(group, [first.id], `plain-${suffix}@example.test`)).toMatchObject({ ok: true, data: { kind: "created" } });
    // A problem with an answer.
    expect(await book(group, [first.id], "not-an-email", { funnel: true })).toMatchObject({ ok: false });
    // Do Not Track on the booking request: booked, not counted.
    pending.headers = new Headers({ "user-agent": BROWSER, dnt: "1" });
    expect(await book(group, [first.id], `dnt-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: true, data: { kind: "created" } });
    pending.headers = new Headers({ "user-agent": BROWSER, "x-real-ip": "203.0.113.50" });
    // Too many attempts: counted, because the group is already known (the requests above looked it up).
    await Promise.all(pending.tasks);
    pending.limited = true;
    expect(await book(group, [first.id], `limited-${suffix}@example.test`, { funnel: true })).toEqual({ ok: false, error: "Too many attempts. Please try again in a minute." });
    pending.limited = false;

    expect(await flushFormAnalytics()).toEqual({ eventDays: 0, failed: 0 });
    await flush();
    expect(await daily(group.id)).toEqual([
      expect.objectContaining({ submitted: 4, registered: 1, mobileRegistered: 1, existing: 1, refusedInvalid: 1, refusedLimited: 1, refusedClosed: 0, refusedOther: 0 }),
    ]);
    expect(await eventRows([first.id, second.id])).toEqual([]);
  });

  it("counts a refused booking by its reason, and a rate-limited one only for a group already known", async () => {
    const group = await makeGroup();
    const closed = await prisma.event.update({ where: { id: (await makeEvent(group)).id }, data: { status: EventStatus.CANCELLED } });
    expect(await book(group, [closed.id], `closed-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: false });
    // A group nobody has asked about yet: a rate-limited request is not looked up.
    const fresh = await makeGroup();
    const freshEvent = await makeEvent(fresh);
    pending.limited = true;
    expect(await book(fresh, [freshEvent.id], `fresh-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: false });
    pending.limited = false;
    await flush();
    expect((await daily(group.id))[0]).toMatchObject({ submitted: 1, refusedClosed: 1 });
    expect(await daily(fresh.id)).toEqual([]);
  });

  it("never counts owners and admins, nor an unpublished group's preview, and still books them", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const hidden = await makeGroup({ isPublished: false });
    const hiddenEvent = await makeEvent(hidden);

    // A member of the organisation is an ordinary visitor here (and this looks the group up).
    pending.userId = memberId;
    expect(await book(group, [event.id], `member-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: true, data: { kind: "created" } });
    await Promise.all(pending.tasks);

    pending.userId = ownerId;
    expect(await book(group, [event.id], `owner-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: true, data: { kind: "created" } });
    expect(await book(hidden, [hiddenEvent.id], `owner-preview-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: true, data: { kind: "created" } });
    pending.userId = adminId;
    expect(await book(group, [event.id], `admin-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: true, data: { kind: "created" } });
    expect(await book(group, [event.id], `admin-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: true, data: { kind: "existing" } });
    // A rate-limited admin on a group already known: still not counted.
    pending.limited = true;
    expect(await book(group, [event.id], `admin-limited-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: false });
    pending.limited = false;
    await flush();
    expect(await daily(group.id)).toEqual([expect.objectContaining({ submitted: 1, registered: 1, existing: 0, refusedLimited: 0 })]);
    expect(await daily(hidden.id)).toEqual([]);
  });
});

describe("the group dashboard read model", () => {
  it("reads the funnel with the group page's views and where people stop, in the group's question order, as counts only", async () => {
    const group = await makeGroup({ questions: ["school", "t_shirt", "lunch"] });
    const event = await makeEvent(group);
    const g = group.id;
    for (let tab = 0; tab < 4; tab += 1) {
      await step({ g, k: "open" });
      await step({ g, k: "start" });
      await step({ g, k: "abandon", l: "q:t_shirt", x: "q:t_shirt" });
    }
    for (let tab = 0; tab < 3; tab += 1) await step({ g, k: "abandon", l: "b:events", x: "q:school" });
    await step({ g, k: "blocked", v: ["q:lunch"], n: true });
    expect(await book(group, [event.id], `reader-${suffix}@example.test`, { funnel: true })).toMatchObject({ ok: true });
    await flush();
    await prisma.eventGroupPageDailyStat.create({ data: { groupId: g, day: new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`), views: 20 } });

    const now = new Date();
    const funnel = await loadGroupFormFunnel(g, now);
    expect(funnel).toMatchObject({ views: 20, opened: 4, started: 4, submitted: 1, registered: 1, existing: 0, abandoned: 7, blocked: 1, completionRate: 25 });
    expect(funnel!.days).toHaveLength(30);
    expect(funnel!.days.at(-1)).toMatchObject({ started: 4, registered: 1, abandoned: 7 });
    const drop = await loadGroupFieldDropOff(g, funnel!.abandoned);
    expect(drop.map((row) => [row.key, row.label, row.lastTouched, row.furthest, row.blocked])).toEqual([
      ["@events", "Event choice", 3, 0, 0],
      ["school", "Question school", 0, 3, 0],
      ["t_shirt", "Question t_shirt", 4, 4, 0],
      ["other", "Other questions", 0, 0, 1],
    ]);
    expect(JSON.stringify([funnel, drop])).not.toContain("example.test");
    expect(JSON.stringify([funnel, drop])).not.toContain("Mira");

    // A range before today holds nothing, nor does a group with nothing counted.
    expect(await loadGroupFormFunnel(g, now, { from: new Date("2025-01-01T00:00:00Z"), to: new Date("2025-01-31T00:00:00Z") })).toBeNull();
    expect(await loadGroupFormFunnel((await makeGroup()).id, now)).toBeNull();
  });
});
