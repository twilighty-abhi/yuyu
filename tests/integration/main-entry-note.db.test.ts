import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
}));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }),
  headers: async () => new Headers({ "x-real-ip": "203.0.113.9" }),
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  getClientIpFromHeaders: () => "203.0.113.9",
}));

import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import { generateScanCode, generateViewToken } from "@/lib/passTokens";
import { checkInByRsvpIdForUser, checkInByTokenForUser, previewCheckInByRsvpIdForUser, previewCheckInByTokenForUser } from "@/lib/core/checkin";
import { notAtMainEntryToday } from "@/lib/core/mainEntryNote";
import { addCheckInDays, checkInDayToDbDate, operatingDayOf } from "@/lib/checkInDays";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";
import { POST as mobileLogin } from "@/app/api/mobile/v1/auth/login/route";
import { POST as mobilePreview } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/preview/route";
import { POST as mobileCheckIn } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/route";

/*
 * The "Not checked in at main entry today" note (docs/EVENT_GROUPS.md,
 * "Main-entry note") on the desk, the PIN station and the mobile API, and
 * its group, organisation and pass scoping.
 */

const HOUR = 60 * 60 * 1000;
const suffix = randomUUID().replaceAll("-", "");
const PASSWORD = "correct horse battery staple";
let orgSlug = "";
let organisationId = "";
let otherOrganisationId = "";
let ownerId = "";
let previousAuthSecret: string | undefined;
let sequence = 0;

async function makeGroup(org: string, label: string) {
  const now = Date.now();
  const group = await prisma.eventGroup.create({
    data: { organisationId: org, title: `Note ${label}`, slug: `note-${label}-${suffix}`, startDateTime: new Date(now - 3 * 24 * HOUR), endDateTime: new Date(now + 3 * 24 * HOUR), timezone: "UTC" },
  });
  return group.id;
}

async function makeEvent(label: string, options: { org?: string; groupId?: string | null; role?: EventGroupRole; start: Date; end: Date; status?: EventStatus; dailyCheckIn?: boolean; pin?: boolean }) {
  const event = await prisma.event.create({
    data: {
      organisationId: options.org ?? organisationId,
      title: `Note ${label}`,
      slug: `note-${label}-${suffix}`,
      startDateTime: options.start,
      endDateTime: options.end,
      timezone: "UTC",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: 50,
      eventGroupId: options.groupId ?? null,
      groupRole: options.groupId ? (options.role ?? EventGroupRole.ACTIVITY) : null,
      dailyCheckIn: options.dailyCheckIn ?? false,
      checkInStationPinHash: options.pin ? "$2a$12$placeholderplaceholderplaceholderplaceholderpla" : null,
      page: { create: { isPublished: true } },
    },
  });
  return event.id;
}

const runningNow = () => ({ start: new Date(Date.now() - HOUR), end: new Date(Date.now() + 2 * HOUR) });

async function makePass(group: string, name: string) {
  sequence += 1;
  const booking = await prisma.passBooking.create({
    data: { eventGroupId: group, contactName: name, contactEmail: `note-${sequence}-${suffix}@example.test`, manageTokenHash: `note-hash-${sequence}-${suffix}` },
  });
  return prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group, name, scanCode: generateScanCode(), viewToken: generateViewToken() } });
}

async function register(eventId: string, pass: { id: string; name: string }) {
  return prisma.rSVP.create({ data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: pass.name, guestEmail: `p-${pass.id}@example.test`, status: RsvpStatus.CONFIRMED } });
}

const desk = (eventId: string, rawInput: string) => ({ organisationSlug: orgSlug, eventId, rawInput });

beforeAll(async () => {
  previousAuthSecret = process.env.AUTH_SECRET;
  process.env.AUTH_SECRET = "main-entry-note-test-secret-0123456789abcdef";
  orgSlug = `note-${suffix}`;
  const owner = await prisma.user.create({ data: { email: `note-owner-${suffix}@example.test`, name: "Note Owner", emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) } });
  ownerId = owner.id;
  organisationId = (await prisma.organisation.create({ data: { name: `Note ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } })).id;
  otherOrganisationId = (await prisma.organisation.create({ data: { name: `Note other ${suffix}`, slug: `note-other-${suffix}` } })).id;
  identity.id = ownerId;
});

afterAll(async () => {
  if (previousAuthSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = previousAuthSecret;
  stationCookie.value = "";
  for (const id of [organisationId, otherOrganisationId]) {
    if (!id) continue;
    await prisma.rSVP.deleteMany({ where: { event: { organisationId: id } } });
    await prisma.organisation.deleteMany({ where: { id } });
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

describe("main-entry note at the desk", () => {
  it("shows at an activity until the pass checks in at today's main entry, and never blocks", async () => {
    const groupId = await makeGroup(organisationId, "desk");
    const main = await makeEvent("desk-main", { groupId, role: EventGroupRole.MAIN_ENTRY, ...runningNow() });
    const workshop = await makeEvent("desk-workshop", { groupId, ...runningNow() });
    const talk = await makeEvent("desk-talk", { groupId, ...runningNow() });
    const pass = await makePass(groupId, "Ada Note");
    await register(main, pass);
    const workshopRsvp = await register(workshop, pass);
    await register(talk, pass);

    const preview = await previewCheckInByTokenForUser(ownerId, desk(workshop, pass.scanCode));
    expect(preview.ok && preview.data).toMatchObject({ rsvpId: workshopRsvp.id, notAtMainEntryToday: true, gate: { ok: true } });
    const byId = await previewCheckInByRsvpIdForUser(ownerId, { organisationSlug: orgSlug, eventId: workshop, rsvpId: workshopRsvp.id });
    expect(byId.ok && byId.data?.notAtMainEntryToday).toBe(true);
    // The note never blocks: the check-in goes through and still carries it.
    const checkedIn = await checkInByRsvpIdForUser(ownerId, { organisationSlug: orgSlug, eventId: workshop, rsvpId: workshopRsvp.id });
    expect(checkedIn.ok && checkedIn.data).toMatchObject({ alreadyCheckedIn: false, notAtMainEntryToday: true });

    // The main entry itself never shows the note.
    const atMain = await checkInByTokenForUser(ownerId, desk(main, pass.scanCode));
    expect(atMain.ok).toBe(true);
    expect(atMain.ok && atMain.data).not.toHaveProperty("notAtMainEntryToday");

    // Once in at main entry, activities stop showing it.
    const later = await checkInByTokenForUser(ownerId, desk(talk, pass.scanCode));
    expect(later.ok && later.data).toMatchObject({ alreadyCheckedIn: false });
    expect(later.ok && later.data).not.toHaveProperty("notAtMainEntryToday");
  });

  it("counts only today's day check-in when the main entry checks in per day", async () => {
    const groupId = await makeGroup(organisationId, "daily");
    const main = await makeEvent("daily-main", { groupId, role: EventGroupRole.MAIN_ENTRY, dailyCheckIn: true, start: new Date(Date.now() - 2 * 24 * HOUR), end: new Date(Date.now() + 2 * 24 * HOUR) });
    const workshop = await makeEvent("daily-workshop", { groupId, ...runningNow() });
    const pass = await makePass(groupId, "Bo Daily");
    const mainRsvp = await register(main, pass);
    await register(workshop, pass);
    // In on an earlier day only: RSVP.checkedInAt is set, but not for today.
    const today = operatingDayOf(new Date(), "UTC", 240);
    const earlier = new Date(Date.now() - 24 * HOUR);
    await prisma.rSVP.update({ where: { id: mainRsvp.id }, data: { checkedInAt: earlier } });
    await prisma.rsvpDayCheckIn.create({ data: { eventId: main, rsvpId: mainRsvp.id, day: checkInDayToDbDate(addCheckInDays(today, -1)), checkedInAt: earlier, source: "online" } });

    const before = await previewCheckInByTokenForUser(ownerId, desk(workshop, pass.scanCode));
    expect(before.ok && before.data?.notAtMainEntryToday).toBe(true);

    const inToday = await checkInByTokenForUser(ownerId, desk(main, pass.scanCode));
    expect(inToday.ok && inToday.data?.checkInDay?.date).toBe(today);
    const after = await previewCheckInByTokenForUser(ownerId, desk(workshop, pass.scanCode));
    expect(after.ok && after.data).not.toHaveProperty("notAtMainEntryToday");
  });

  it("stays away when the group has no main entry today", async () => {
    const noMain = await makeGroup(organisationId, "none");
    const solo = await makeEvent("none-activity", { groupId: noMain, ...runningNow() });
    const pass = await makePass(noMain, "Cy None");
    await register(solo, pass);
    const result = await previewCheckInByTokenForUser(ownerId, desk(solo, pass.scanCode));
    expect(result.ok && result.data).not.toHaveProperty("notAtMainEntryToday");

    const laterGroup = await makeGroup(organisationId, "later");
    await makeEvent("later-main", { groupId: laterGroup, role: EventGroupRole.MAIN_ENTRY, start: new Date(Date.now() + 3 * 24 * HOUR), end: new Date(Date.now() + 3 * 24 * HOUR + 8 * HOUR) });
    await makeEvent("later-draft-main", { groupId: laterGroup, role: EventGroupRole.MAIN_ENTRY, status: EventStatus.DRAFT, ...runningNow() });
    const laterActivity = await makeEvent("later-activity", { groupId: laterGroup, ...runningNow() });
    const laterPass = await makePass(laterGroup, "Di Later");
    await register(laterActivity, laterPass);
    // A main entry on another day, or one still in draft, doesn't count.
    expect(await notAtMainEntryToday({ organisationId, eventGroupId: laterGroup, groupRole: EventGroupRole.ACTIVITY }, laterPass.id)).toBe(false);
  });

  it("is scoped to the scanned event's group, organisation and pass", async () => {
    const withMain = await makeGroup(organisationId, "scoped-a");
    const main = await makeEvent("scoped-main", { groupId: withMain, role: EventGroupRole.MAIN_ENTRY, ...runningNow() });
    const activityA = await makeEvent("scoped-activity", { groupId: withMain, ...runningNow() });
    const plain = await makeEvent("scoped-plain", { ...runningNow() });
    const passA = await makePass(withMain, "Eve Scoped");
    const passB = await makePass(withMain, "Fin Scoped");
    await register(activityA, passA);
    await register(activityA, passB);
    // Fin's main-entry check-in doesn't help Eve.
    const finMain = await register(main, passB);
    await prisma.rSVP.update({ where: { id: finMain.id }, data: { checkedInAt: new Date() } });
    expect(await notAtMainEntryToday({ organisationId, eventGroupId: withMain, groupRole: EventGroupRole.ACTIVITY }, passA.id)).toBe(true);
    expect(await notAtMainEntryToday({ organisationId, eventGroupId: withMain, groupRole: EventGroupRole.ACTIVITY }, passB.id)).toBe(false);

    // A group without a main entry today, next to one with: no note.
    const sibling = await makeGroup(organisationId, "scoped-b");
    const siblingActivity = await makeEvent("scoped-sibling", { groupId: sibling, ...runningNow() });
    const passC = await makePass(sibling, "Gil Sibling");
    await register(siblingActivity, passC);
    const siblingScan = await previewCheckInByTokenForUser(ownerId, desk(siblingActivity, passC.scanCode));
    expect(siblingScan.ok && siblingScan.data).not.toHaveProperty("notAtMainEntryToday");

    // The wrong organisation never reads the group.
    expect(await notAtMainEntryToday({ organisationId: otherOrganisationId, eventGroupId: withMain, groupRole: EventGroupRole.ACTIVITY }, passA.id)).toBe(false);
    // Ordinary events and tickets without a pass never get the note.
    const ticket = await prisma.rSVP.create({ data: { eventId: plain, attendeeKey: `guest:plain-${suffix}@example.test`, guestName: "Hal Plain", guestEmail: `plain-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });
    const plainScan = await previewCheckInByTokenForUser(ownerId, desk(plain, ticket.checkInToken));
    expect(plainScan.ok && plainScan.data).not.toHaveProperty("notAtMainEntryToday");
    const groupTicket = await prisma.rSVP.findFirstOrThrow({ where: { eventId: activityA, passId: passA.id } });
    expect(await notAtMainEntryToday({ organisationId, eventGroupId: withMain, groupRole: EventGroupRole.ACTIVITY }, null)).toBe(false);
    expect(groupTicket.passId).toBe(passA.id);
  });
});

describe("main-entry note at the PIN station", () => {
  it("returns only the boolean note on preview and check-in", async () => {
    const groupId = await makeGroup(organisationId, "station");
    const stationMain = await makeEvent("station-main", { groupId, role: EventGroupRole.MAIN_ENTRY, ...runningNow() });
    const stationEventId = await makeEvent("station-activity", { groupId, pin: true, ...runningNow() });
    const event = await prisma.event.findUniqueOrThrow({ where: { id: stationEventId } });
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    const pass = await makePass(groupId, "Ivy Station");
    const rsvp = await register(stationEventId, pass);
    const mainRsvp = await register(stationMain, pass);
    const call = (body: Record<string, unknown>) =>
      stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }) }));

    const preview = await (await call({ action: "previewToken", rawInput: pass.scanCode })).json();
    expect(preview).toMatchObject({ ok: true, data: { rsvpId: rsvp.id, notAtMainEntryToday: true } });
    const checkIn = await (await call({ action: "checkInRsvp", rsvpId: rsvp.id })).json();
    expect(checkIn).toMatchObject({ ok: true, data: { alreadyCheckedIn: false, notAtMainEntryToday: true } });

    // After the main-entry check-in the note goes, and it was the only extra field.
    await prisma.rSVP.update({ where: { id: mainRsvp.id }, data: { checkedInAt: new Date() } });
    const after = await (await call({ action: "previewToken", rawInput: pass.scanCode })).json();
    expect(after.ok).toBe(true);
    expect(after.data).not.toHaveProperty("notAtMainEntryToday");
    const extra = Object.keys(preview.data).filter((key) => !(key in after.data));
    expect(extra).toEqual(["notAtMainEntryToday"]);
    stationCookie.value = "";
  });
});

describe("main-entry note in the mobile API", () => {
  const body = (value: unknown, token: string) =>
    new Request("https://yuyu.test/x", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(value) });
  const params = (eventId: string) => ({ params: Promise.resolve({ orgSlug, eventId }) });

  it("adds notAtMainEntryToday to preview and check-in results", async () => {
    const login = await mobileLogin(
      new Request("https://yuyu.test/api/mobile/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `note-owner-${suffix}@example.test`, password: PASSWORD, deviceName: "Gate phone", platform: "android" }) }),
      { params: Promise.resolve({}) },
    );
    expect(login.status).toBe(200);
    const token = ((await login.json()).data as { accessToken: string }).accessToken;
    const groupId = await makeGroup(organisationId, "mobile");
    await makeEvent("mobile-main", { groupId, role: EventGroupRole.MAIN_ENTRY, ...runningNow() });
    const activity = await makeEvent("mobile-activity", { groupId, ...runningNow() });
    const pass = await makePass(groupId, "Jo Mobile");
    await register(activity, pass);

    const preview = await (await mobilePreview(body({ rawInput: pass.scanCode }, token), params(activity))).json();
    expect(preview).toMatchObject({ ok: true, data: { notAtMainEntryToday: true } });
    const checkIn = await (await mobileCheckIn(body({ rawInput: pass.scanCode }, token), params(activity))).json();
    expect(checkIn).toMatchObject({ ok: true, data: { alreadyCheckedIn: false, notAtMainEntryToday: true } });
  });
});
