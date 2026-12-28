import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }) }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  getClientIpFromHeaders: () => "203.0.113.9",
}));

import { prisma } from "@/lib/db";
import {
  checkInByRsvpIdForUser,
  checkInByTokenForUser,
  loadRecentCheckInsForUser,
  lookupAttendeesForCheckInForUser,
  previewCheckInByRsvpIdForUser,
  previewCheckInByTokenForUser,
  undoCheckInForUser,
} from "@/lib/core/checkin";
import { checkInToListForUser, createCheckInListForUser } from "@/lib/core/checkinLists";
import { loadCheckInLists } from "@/lib/eventDashboard/checkInLists";
import { loadCheckInStats } from "@/lib/checkInDayState";
import { createCheckInStationProof, hashStationPin } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";

/*
 * Per-day entry check-in at the desk, the PIN station and in check-in lists
 * (docs/DAILY_CHECK_IN.md). Events in 2035 are in the future, so "today"
 * clamps to Day 1; Day 2 is reached by picking it at the desk.
 */

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `daily-desk-${suffix}`;
let organisationId = "";
let ownerId = "";
let sequence = 0;

const DAY1 = "2035-03-06";
const DAY2 = "2035-03-07";

async function createEvent(options: { dailyCheckIn?: boolean; start?: Date; end?: Date; pin?: boolean } = {}) {
  sequence += 1;
  return prisma.event.create({ data: {
    organisationId,
    title: `Daily desk ${sequence}`,
    slug: `daily-desk-${suffix}-${sequence}`,
    startDateTime: options.start ?? new Date("2035-03-06T09:00:00Z"),
    endDateTime: options.end ?? new Date("2035-03-07T18:00:00Z"),
    timezone: "UTC",
    status: EventStatus.PUBLISHED,
    privacyType: EventPrivacyType.PUBLIC,
    dailyCheckIn: options.dailyCheckIn ?? true,
    ...(options.pin ? { checkInStationPinHash: await hashStationPin("12345678") } : {}),
  } });
}

async function register(eventId: string, name = "Guest") {
  sequence += 1;
  const email = `daily-desk-${sequence}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${email}`, guestEmail: email, guestName: `${name} ${sequence}`, status: RsvpStatus.CONFIRMED } });
}

const target = (eventId: string) => ({ organisationSlug: orgSlug, eventId });

beforeAll(async () => {
  ownerId = (await prisma.user.create({ data: { email: `daily-desk-owner-${suffix}@example.test`, name: "Owner" } })).id;
  organisationId = (await prisma.organisation.create({ data: { name: `Daily desk ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } })).id;
});

/** Moves only the clock (Date), so a check-in for Day 2 isn't a future day. Timers stay real for the database. */
function clockAt(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

describe("desk on an event without per-day check-in", () => {
  it("keeps the whole-event check-in and adds no day fields", async () => {
    const event = await createEvent({ dailyCheckIn: false });
    const rsvp = await register(event.id);
    const first = await checkInByTokenForUser(ownerId, { ...target(event.id), rawInput: rsvp.checkInToken });
    expect(first.ok && first.data).toMatchObject({ alreadyCheckedIn: false });
    expect(first.ok && "checkInDay" in first.data!).toBe(false);
    const second = await checkInByTokenForUser(ownerId, { ...target(event.id), rawInput: rsvp.checkInToken, day: DAY2 });
    expect(second.ok && second.data).toMatchObject({ alreadyCheckedIn: true });
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: rsvp.id } })).toBe(0);
    const undo = await undoCheckInForUser(ownerId, { ...target(event.id), rsvpId: rsvp.id });
    expect(undo.ok).toBe(true);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt).toBeNull();
  });
});

describe("desk on an event with per-day check-in", () => {
  it("checks a guest in once per day, defaulting to today and accepting a picked day", async () => {
    const event = await createEvent();
    const rsvp = await register(event.id);
    clockAt("2035-03-06T12:00:00Z");

    // Day 1 by the ticket's check-in code (what its QR holds); the scans below use the ticket token of an older QR.
    const day1 = await checkInByTokenForUser(ownerId, { ...target(event.id), rawInput: rsvp.scanCode });
    expect(day1.ok).toBe(true);
    expect(day1.ok && day1.data).toMatchObject({ alreadyCheckedIn: false, checkInDay: { date: DAY1, number: 1 } });
    const firstAt = day1.ok ? day1.data!.checkedInAt : null;
    expect(day1.ok && day1.data!.firstCheckedInAt).toBe(firstAt);

    const again = await checkInByTokenForUser(ownerId, { ...target(event.id), rawInput: rsvp.checkInToken, day: DAY1 });
    expect(again.ok && again.data).toMatchObject({ alreadyCheckedIn: true, checkedInAt: firstAt, checkInDay: { date: DAY1 } });

    const previewDay2 = await previewCheckInByTokenForUser(ownerId, { ...target(event.id), rawInput: rsvp.checkInToken, day: DAY2 });
    expect(previewDay2.ok && previewDay2.data).toMatchObject({ alreadyCheckedIn: false, checkedInAt: null, firstCheckedInAt: firstAt, checkInDay: { date: DAY2, number: 2 } });

    // Day 2 hasn't started yet: a check-in for it is refused, a preview is not.
    expect(await checkInByRsvpIdForUser(ownerId, { ...target(event.id), rsvpId: rsvp.id, day: DAY2 })).toEqual({ ok: false, error: "You can't check in for a future day." });
    expect(await checkInByTokenForUser(ownerId, { ...target(event.id), rawInput: rsvp.checkInToken, day: DAY2 })).toEqual({ ok: false, error: "You can't check in for a future day." });

    clockAt("2035-03-07T12:00:00Z");
    const day2 = await checkInByRsvpIdForUser(ownerId, { ...target(event.id), rsvpId: rsvp.id, day: DAY2 });
    expect(day2.ok && day2.data).toMatchObject({ alreadyCheckedIn: false, firstCheckedInAt: firstAt, checkInDay: { date: DAY2 } });
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: rsvp.id } })).toBe(2);

    const previewById = await previewCheckInByRsvpIdForUser(ownerId, { ...target(event.id), rsvpId: rsvp.id, day: DAY2 });
    expect(previewById.ok && previewById.data).toMatchObject({ alreadyCheckedIn: true, checkInDay: { date: DAY2 } });
  });

  it("refuses a day the event doesn't have", async () => {
    const event = await createEvent();
    const rsvp = await register(event.id);
    for (const day of ["2035-03-09", "2035-02-30"]) {
      const res = await checkInByTokenForUser(ownerId, { ...target(event.id), rawInput: rsvp.checkInToken, day });
      expect(res).toMatchObject({ ok: false, error: "Pick a day of this event." });
    }
    expect(await checkInByTokenForUser(ownerId, { ...target(event.id), rawInput: rsvp.checkInToken, day: "6 March" })).toMatchObject({ ok: false });
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: rsvp.id } })).toBe(0);
  });

  it("looks guests up, lists Recent and undoes per day without touching other days", async () => {
    const event = await createEvent();
    clockAt("2035-03-07T12:00:00Z");
    const both = await register(event.id, "Searchable Both");
    const onlyDay1 = await register(event.id, "Searchable One");
    await checkInByRsvpIdForUser(ownerId, { ...target(event.id), rsvpId: both.id, day: DAY1 });
    await checkInByRsvpIdForUser(ownerId, { ...target(event.id), rsvpId: both.id, day: DAY2 });
    await checkInByRsvpIdForUser(ownerId, { ...target(event.id), rsvpId: onlyDay1.id, day: DAY1 });

    const lookup = await lookupAttendeesForCheckInForUser(ownerId, { ...target(event.id), query: "Searchable", day: DAY2 });
    const rows = lookup.ok ? lookup.data!.rows : [];
    expect(rows.find((row) => row.rsvpId === both.id)?.checkedInAt).not.toBeNull();
    expect(rows.find((row) => row.rsvpId === onlyDay1.id)).toMatchObject({ checkedInAt: null });
    expect(rows.find((row) => row.rsvpId === onlyDay1.id)?.firstCheckedInAt).not.toBeNull();

    const recentDay2 = await loadRecentCheckInsForUser(ownerId, { ...target(event.id), day: DAY2 });
    expect(recentDay2.ok && recentDay2.data!.rows.map((row) => row.rsvpId)).toEqual([both.id]);
    const recentDay1 = await loadRecentCheckInsForUser(ownerId, { ...target(event.id), day: DAY1 });
    expect(recentDay1.ok && recentDay1.data!.rows.map((row) => row.rsvpId).sort()).toEqual([both.id, onlyDay1.id].sort());

    const stats = await loadCheckInStats(event, { date: DAY2, number: 2, label: "Day 2" });
    expect(stats).toMatchObject({ confirmed: 2, checkedIn: 1, checkedInAnyDay: 2 });
    expect(stats.days?.map((day) => day.checkedIn)).toEqual([2, 1]);

    expect((await undoCheckInForUser(ownerId, { ...target(event.id), rsvpId: both.id, day: DAY2 })).ok).toBe(true);
    const again = await undoCheckInForUser(ownerId, { ...target(event.id), rsvpId: both.id, day: DAY2 });
    expect(again.ok).toBe(false);
    expect(!again.ok && again.error).toContain("Day 2");
    const remaining = await prisma.rsvpDayCheckIn.findMany({ where: { rsvpId: both.id }, select: { day: true } });
    expect(remaining.map((row) => row.day.toISOString().slice(0, 10))).toEqual([DAY1]);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: both.id } })).checkedInAt).not.toBeNull();
  });
});

describe("PIN station on an event with per-day check-in", () => {
  it("works on today, reports per-day counts and never takes a day from the client", async () => {
    const start = new Date(Date.now() + 60 * 60 * 1000);
    const event = await createEvent({ start, end: new Date(start.getTime() + 50 * 60 * 60 * 1000), pin: true });
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    expect(stationCookie.value).toBeTruthy();
    const rsvp = await register(event.id, "Station Guest");
    const call = async (body: Record<string, unknown>) =>
      stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }) }));

    const bootstrap = await (await call({ action: "bootstrap" })).json();
    expect(bootstrap.ok).toBe(true);
    expect(bootstrap.data.checkInDay).toMatchObject({ number: 1 });
    expect(bootstrap.data.stats).toMatchObject({ confirmed: 1, checkedIn: 0, checkedInAnyDay: 0 });
    expect(bootstrap.data.stats.days.length).toBeGreaterThanOrEqual(2);

    const checkedIn = await (await call({ action: "checkInRsvp", rsvpId: rsvp.id })).json();
    expect(checkedIn.ok).toBe(true);
    expect(checkedIn.data).toMatchObject({ alreadyCheckedIn: false, checkInDay: { number: 1 } });
    expect(checkedIn.data.firstCheckedInAt).toBe(checkedIn.data.checkedInAt);
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: rsvp.id } })).toBe(1);

    const twice = await (await call({ action: "checkInRsvp", rsvpId: rsvp.id })).json();
    expect(twice.data).toMatchObject({ alreadyCheckedIn: true });

    const smuggled = await call({ action: "checkInRsvp", rsvpId: rsvp.id, day: "2035-03-07" });
    expect(smuggled.status).toBe(400);

    expect((await (await call({ action: "undo", rsvpId: rsvp.id })).json()).ok).toBe(true);
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: rsvp.id } })).toBe(0);
    stationCookie.value = "";
  });
});

describe("check-in lists on an event with per-day check-in", () => {
  it("creates one list per day and checks entry on the list's own day", async () => {
    const event = await createEvent();
    const guest = await register(event.id, "List Guest");
    const created = await createCheckInListForUser(ownerId, { ...target(event.id), name: "Lunch", requiresEntryCheckIn: true, eachDay: true });
    expect(created.ok).toBe(true);
    const lists = await prisma.checkInList.findMany({ where: { eventId: event.id }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true, eventDay: true } });
    expect(lists.map((list) => [list.name, list.eventDay?.toISOString().slice(0, 10)])).toEqual([["Lunch · Day 1", DAY1], ["Lunch · Day 2", DAY2]]);

    await checkInByRsvpIdForUser(ownerId, { ...target(event.id), rsvpId: guest.id, day: DAY1 });
    const day2List = lists[1]!;
    const refused = await checkInToListForUser(ownerId, { ...target(event.id), listId: day2List.id, rsvpId: guest.id });
    expect(refused).toMatchObject({ ok: false });
    const day1List = await checkInToListForUser(ownerId, { ...target(event.id), listId: lists[0]!.id, rsvpId: guest.id });
    expect(day1List.ok && day1List.data).toMatchObject({ alreadyCheckedIn: false });
    expect(day1List.ok && day1List.data!.entryCheckedInAt).not.toBeNull();

    clockAt("2035-03-07T12:00:00Z");
    await checkInByRsvpIdForUser(ownerId, { ...target(event.id), rsvpId: guest.id, day: DAY2 });
    expect((await checkInToListForUser(ownerId, { ...target(event.id), listId: day2List.id, rsvpId: guest.id })).ok).toBe(true);

    const views = await loadCheckInLists(event.id);
    expect(views.map((view) => [view.eventDay, view.eligible, view.collected])).toEqual([[DAY1, 1, 1], [DAY2, 1, 1]]);
  });

  it("refuses one list per day on an event without per-day check-in", async () => {
    const event = await createEvent({ dailyCheckIn: false });
    expect(await createCheckInListForUser(ownerId, { ...target(event.id), name: "Swag", eachDay: true })).toMatchObject({ ok: false });
    const plain = await createCheckInListForUser(ownerId, { ...target(event.id), name: "Swag" });
    expect(plain.ok && plain.data).toMatchObject({ eventDay: null });
  });
});
