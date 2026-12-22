import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { commitCheckInProjection, commitCheckInProjectionTx, commitUndoCheckInProjection } from "@/lib/checkInMutations";
import { setDailyCheckInForUser, eventDayCheckInGuard } from "@/lib/core/checkInDays";

/*
 * Per-day entry check-in (docs/DAILY_CHECK_IN.md): the day-aware commit and
 * undo, and the "Separate check-in for each day" setting.
 */

const suffix = randomUUID().replaceAll("-", "");
let organisationId = "";
let otherOrganisationId = "";
let ownerId = "";
let memberId = "";
let editorId = "";
let sequence = 0;

const DAY1 = "2035-03-06";
const DAY2 = "2035-03-07";
// Two days in UTC, 09:00 Day 1 to 18:00 Day 2.
const twoDayWindow = { startDateTime: new Date("2035-03-06T09:00:00Z"), endDateTime: new Date("2035-03-07T18:00:00Z"), timezone: "UTC" };

async function createEvent(options: { dailyCheckIn?: boolean; organisation?: string; window?: typeof twoDayWindow } = {}) {
  sequence += 1;
  const window = options.window ?? twoDayWindow;
  return prisma.event.create({ data: {
    organisationId: options.organisation ?? organisationId,
    title: `Daily ${sequence}`,
    slug: `daily-${suffix}-${sequence}`,
    ...window,
    status: EventStatus.PUBLISHED,
    privacyType: EventPrivacyType.PUBLIC,
    dailyCheckIn: options.dailyCheckIn ?? true,
  } });
}

async function register(eventId: string, status: RsvpStatus = RsvpStatus.CONFIRMED) {
  sequence += 1;
  return prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:daily-${sequence}-${suffix}@example.test`, guestEmail: `daily-${sequence}-${suffix}@example.test`, status } });
}

const checkIn = (rsvpId: string, day: string | null, at: string, force = false) =>
  commitCheckInProjection({ rsvpId, actorUserId: null, source: "online", checkedInAt: new Date(at), force, day });

describe.sequential("per-day check-in", () => {
  beforeAll(async () => {
    const [owner, member, editor] = await Promise.all(["owner", "member", "editor"].map((label) =>
      prisma.user.create({ data: { email: `daily-${label}-${suffix}@example.test`, name: label } })));
    ownerId = owner!.id;
    memberId = member!.id;
    editorId = editor!.id;
    const organisation = await prisma.organisation.create({ data: {
      name: `Daily ${suffix}`,
      slug: `daily-${suffix}`,
      memberships: { create: [{ userId: ownerId, role: MembershipRole.OWNER }, { userId: memberId, role: MembershipRole.MEMBER }] },
    } });
    organisationId = organisation.id;
    otherOrganisationId = (await prisma.organisation.create({ data: { name: `Other ${suffix}`, slug: `daily-other-${suffix}` } })).id;
  });

  afterAll(async () => {
    await prisma.organisation.deleteMany({ where: { id: { in: [organisationId, otherOrganisationId].filter(Boolean) } } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId, editorId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  describe("commit and undo", () => {
    it("admits exactly one check-in per day when two devices scan at once", async () => {
      const event = await createEvent();
      const rsvp = await register(event.id);
      const results = await Promise.all([checkIn(rsvp.id, DAY1, "2035-03-06T09:30:00Z"), checkIn(rsvp.id, DAY1, "2035-03-06T09:30:01Z")]);
      expect(results.map((result) => result.state).sort()).toEqual(["already-checked-in", "checked-in"]);
      expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: rsvp.id } })).toBe(1);
      expect(await prisma.checkInEvent.count({ where: { rsvpId: rsvp.id, action: "CHECKED_IN" } })).toBe(1);
    });

    it("counts Day 1 and Day 2 separately and keeps the earliest on the registration", async () => {
      const event = await createEvent();
      const rsvp = await register(event.id);
      expect(await checkIn(rsvp.id, DAY1, "2035-03-06T09:30:00Z")).toMatchObject({ state: "checked-in", day: DAY1 });
      expect(await checkIn(rsvp.id, DAY2, "2035-03-07T09:10:00Z")).toMatchObject({ state: "checked-in", day: DAY2 });
      expect(await checkIn(rsvp.id, DAY2, "2035-03-07T09:20:00Z")).toEqual({ state: "already-checked-in", checkedInAt: new Date("2035-03-07T09:10:00Z"), day: DAY2 });
      const stored = await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } });
      expect(stored.checkedInAt?.toISOString()).toBe("2035-03-06T09:30:00.000Z");
      const history = await prisma.checkInEvent.findMany({ where: { rsvpId: rsvp.id }, orderBy: { occurredAt: "asc" } });
      expect(history.map((row) => row.day?.toISOString().slice(0, 10))).toEqual([DAY1, DAY2]);
    });

    it("never lowers checkedInAt for a repeat scan of a day already checked in", async () => {
      const event = await createEvent();
      const rsvp = await register(event.id);
      await checkIn(rsvp.id, DAY2, "2035-03-07T10:00:00Z");
      await checkIn(rsvp.id, DAY2, "2035-03-07T08:00:00Z");
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt?.toISOString()).toBe("2035-03-07T10:00:00.000Z");
    });

    it("undoes one day only and moves checkedInAt to the earliest remaining day", async () => {
      const event = await createEvent();
      const rsvp = await register(event.id);
      await checkIn(rsvp.id, DAY1, "2035-03-06T09:30:00Z");
      await checkIn(rsvp.id, DAY2, "2035-03-07T09:10:00Z");
      expect(await commitUndoCheckInProjection({ rsvpId: rsvp.id, actorUserId: null, source: "online", day: DAY1 })).toBe(true);
      const afterUndo = await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } });
      expect(afterUndo.checkedInAt?.toISOString()).toBe("2035-03-07T09:10:00.000Z");
      expect(await prisma.rsvpDayCheckIn.findMany({ where: { rsvpId: rsvp.id }, select: { day: true } })).toEqual([{ day: new Date(`${DAY2}T00:00:00Z`) }]);
      expect(await commitUndoCheckInProjection({ rsvpId: rsvp.id, actorUserId: null, source: "online", day: DAY1 })).toBe(false);
      expect(await commitUndoCheckInProjection({ rsvpId: rsvp.id, actorUserId: null, source: "online", day: DAY2 })).toBe(true);
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt).toBeNull();
      const undo = await prisma.checkInEvent.findFirst({ where: { rsvpId: rsvp.id, action: "CHECK_IN_UNDONE" }, orderBy: { occurredAt: "asc" } });
      expect(undo?.day?.toISOString().slice(0, 10)).toBe(DAY1);
    });

    it("keeps the projection consistent when an undo races a scan", async () => {
      const event = await createEvent();
      for (let round = 0; round < 5; round += 1) {
        const rsvp = await register(event.id);
        await checkIn(rsvp.id, DAY1, "2035-03-06T09:30:00Z");
        await Promise.all([
          commitUndoCheckInProjection({ rsvpId: rsvp.id, actorUserId: null, source: "online", day: DAY1 }),
          checkIn(rsvp.id, DAY2, "2035-03-07T09:00:00Z"),
        ]);
        const rows = await prisma.rsvpDayCheckIn.findMany({ where: { rsvpId: rsvp.id }, select: { checkedInAt: true } });
        const earliest = rows.map((row) => row.checkedInAt.getTime()).sort()[0];
        const stored = await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } });
        expect(stored.checkedInAt?.getTime() ?? null).toBe(earliest ?? null);
        expect(rows).toHaveLength(1);
      }
    });

    it("refuses an ineligible registration and a missing one", async () => {
      const event = await createEvent();
      const waitlisted = await register(event.id, RsvpStatus.WAITLISTED);
      expect(await checkIn(waitlisted.id, DAY1, "2035-03-06T09:30:00Z")).toEqual({ state: "ineligible", status: RsvpStatus.WAITLISTED });
      expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: waitlisted.id } })).toBe(0);
      expect(await checkIn(waitlisted.id, DAY1, "2035-03-06T09:30:00Z", true)).toMatchObject({ state: "checked-in" });
      expect(await checkIn(`missing-${suffix}`, DAY1, "2035-03-06T09:30:00Z")).toEqual({ state: "missing" });
    });

    it("leaves whole-event check-in exactly as before", async () => {
      const event = await createEvent({ dailyCheckIn: false });
      const rsvp = await register(event.id);
      expect(await checkIn(rsvp.id, null, "2035-03-06T09:30:00Z")).toEqual({ state: "checked-in", checkedInAt: new Date("2035-03-06T09:30:00Z") });
      expect(await checkIn(rsvp.id, null, "2035-03-06T09:40:00Z")).toEqual({ state: "already-checked-in", checkedInAt: new Date("2035-03-06T09:30:00Z") });
      expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: rsvp.id } })).toBe(0);
      const history = await prisma.checkInEvent.findMany({ where: { rsvpId: rsvp.id } });
      expect(history).toHaveLength(1);
      expect(history[0]!.day).toBeNull();
      expect(await commitUndoCheckInProjection({ rsvpId: rsvp.id, actorUserId: null, source: "online" })).toBe(true);
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt).toBeNull();
    });

    it("defers publishing until the caller commits, and nothing is written if it rolls back", async () => {
      const event = await createEvent();
      const rsvp = await register(event.id);
      await expect(prisma.$transaction(async (tx) => {
        const committed = await commitCheckInProjectionTx(tx, { rsvpId: rsvp.id, actorUserId: null, source: "online", checkedInAt: new Date("2035-03-06T09:30:00Z"), force: false, day: DAY1 });
        expect(committed.result.state).toBe("checked-in");
        throw new Error("roll back");
      })).rejects.toThrow("roll back");
      expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: rsvp.id } })).toBe(0);
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt).toBeNull();
    });

    it("rejects a malformed day", async () => {
      const event = await createEvent();
      const rsvp = await register(event.id);
      await expect(checkIn(rsvp.id, "06/03/2035", "2035-03-06T09:30:00Z")).rejects.toThrow("Invalid check-in day.");
    });
  });

  describe("the setting", () => {
    const set = (userId: string | null, eventId: string, enabled: boolean, extra: Record<string, unknown> = {}) =>
      setDailyCheckInForUser(userId, { organisationSlug: `daily-${suffix}`, eventId, enabled, ...extra });

    it("turns on for an owner and copies existing check-ins to their day", async () => {
      const event = await createEvent({ dailyCheckIn: false });
      const early = await register(event.id);
      const late = await register(event.id);
      await checkIn(early.id, null, "2035-03-06T09:30:00Z");
      await checkIn(late.id, null, "2035-03-07T09:30:00Z");
      expect(await set(ownerId, event.id, true)).toMatchObject({ ok: true, data: { dailyCheckIn: true, backfilled: 2 } });
      const rows = await prisma.rsvpDayCheckIn.findMany({ where: { eventId: event.id }, orderBy: { day: "asc" }, select: { rsvpId: true, day: true, source: true } });
      expect(rows).toEqual([
        { rsvpId: early.id, day: new Date(`${DAY1}T00:00:00Z`), source: "enable-backfill" },
        { rsvpId: late.id, day: new Date(`${DAY2}T00:00:00Z`), source: "enable-backfill" },
      ]);
      expect(await prisma.auditEvent.count({ where: { action: "EVENT_DAILY_CHECK_IN_UPDATED", targetId: event.id } })).toBe(1);
    });

    it("refuses a one-day event, a member, a collaborator without edit rights, and another organisation", async () => {
      const oneDay = await createEvent({ dailyCheckIn: false, window: { startDateTime: new Date("2035-03-06T09:00:00Z"), endDateTime: new Date("2035-03-06T18:00:00Z"), timezone: "UTC" } });
      expect(await set(ownerId, oneDay.id, true)).toEqual({ ok: false, error: "The event runs on one day." });
      const event = await createEvent({ dailyCheckIn: false });
      expect((await set(memberId, event.id, true)).ok).toBe(false);
      await prisma.eventCollaborator.create({ data: { userId: editorId, eventId: event.id, permissions: [EventPermission.CHECK_IN] } });
      expect((await set(editorId, event.id, true)).ok).toBe(false);
      await prisma.eventCollaborator.updateMany({ where: { userId: editorId, eventId: event.id }, data: { permissions: [EventPermission.EDIT_DETAILS] } });
      expect((await set(editorId, event.id, true)).ok).toBe(true);
      const foreign = await createEvent({ dailyCheckIn: false, organisation: otherOrganisationId });
      expect(await set(ownerId, foreign.id, true)).toEqual({ ok: false, error: "Event not found." });
      expect((await prisma.event.findUniqueOrThrow({ where: { id: foreign.id } })).dailyCheckIn).toBe(false);
      expect((await set(null, event.id, false)).ok).toBe(false);
    });

    it("turns off only while no one has checked in after Day 1", async () => {
      const event = await createEvent({ dailyCheckIn: true });
      const rsvp = await register(event.id);
      await checkIn(rsvp.id, DAY1, "2035-03-06T09:30:00Z");
      expect(await set(ownerId, event.id, false)).toMatchObject({ ok: true, data: { dailyCheckIn: false } });
      expect(await prisma.rsvpDayCheckIn.count({ where: { eventId: event.id } })).toBe(0);
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt?.toISOString()).toBe("2035-03-06T09:30:00.000Z");

      const busy = await createEvent({ dailyCheckIn: true });
      const guest = await register(busy.id);
      await checkIn(guest.id, DAY2, "2035-03-07T09:30:00Z");
      expect(await set(ownerId, busy.id, false)).toEqual({ ok: false, error: "People have checked in on later days, so separate check-in for each day can't be turned off." });
      expect((await prisma.event.findUniqueOrThrow({ where: { id: busy.id } })).dailyCheckIn).toBe(true);
    });

    it("changes the day start only when existing day check-ins still fit", async () => {
      const event = await createEvent({ dailyCheckIn: true });
      expect(await set(ownerId, event.id, true, { dayStartMinute: 0 })).toMatchObject({ ok: true });
      expect((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).checkInDayStartMinute).toBe(0);
      expect((await set(ownerId, event.id, true, { dayStartMinute: 721 })).ok).toBe(false);
    });

    it("guards event edits that would orphan day check-ins", async () => {
      const event = await createEvent({ dailyCheckIn: true });
      const rsvp = await register(event.id);
      await checkIn(rsvp.id, DAY2, "2035-03-07T09:30:00Z");
      const guard = (window: { startDateTime: Date; endDateTime: Date; timezone: string }) => prisma.$transaction((tx) => eventDayCheckInGuard(tx, event.id, window));
      expect(await guard(twoDayWindow)).toEqual({ ok: true, turnOff: false });
      // Shortened to Day 1 only: Day 2's check-in would fall outside the event.
      expect(await guard({ ...twoDayWindow, endDateTime: new Date("2035-03-06T18:00:00Z") })).toMatchObject({ ok: false });
      // Moved a week later: no existing day fits.
      expect(await guard({ startDateTime: new Date("2035-03-13T09:00:00Z"), endDateTime: new Date("2035-03-14T18:00:00Z"), timezone: "UTC" })).toMatchObject({ ok: false });
      // Lengthened: still fits.
      expect(await guard({ ...twoDayWindow, endDateTime: new Date("2035-03-08T18:00:00Z") })).toEqual({ ok: true, turnOff: false });

      const quiet = await createEvent({ dailyCheckIn: true });
      expect(await prisma.$transaction((tx) => eventDayCheckInGuard(tx, quiet.id, { ...twoDayWindow, endDateTime: new Date("2035-03-06T18:00:00Z") }))).toEqual({ ok: true, turnOff: true });
    });

    it("refuses an edit that removes a day a check-in list is tied to", async () => {
      const event = await createEvent({ dailyCheckIn: true });
      await prisma.checkInList.create({ data: { eventId: event.id, name: "Lunch · Day 2", eventDay: new Date(`${DAY2}T00:00:00Z`), requiresEntryCheckIn: true } });
      const shortened = { ...twoDayWindow, endDateTime: new Date("2035-03-06T18:00:00Z") };
      const guard = () => prisma.$transaction((tx) => eventDayCheckInGuard(tx, event.id, shortened));
      expect(await guard()).toMatchObject({ ok: false, error: expect.stringContaining("check-in list") });
      // An archived list is read-only, so it no longer blocks the edit.
      await prisma.checkInList.updateMany({ where: { eventId: event.id }, data: { archived: true } });
      expect(await guard()).toEqual({ ok: true, turnOff: true });
    });
  });
});
