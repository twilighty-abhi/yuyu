import { randomUUID } from "node:crypto";
import { EventEntryMode, EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ "x-real-ip": "203.0.113.9" }),
}));

import { prisma } from "@/lib/db";
import { generateScanCode, generateViewToken } from "@/lib/passTokens";
import { admitWalkInForUser, undoCheckInForUser } from "@/lib/core/checkin";
import { admitWalkIn } from "@/lib/core/walkInEntry";
import { bookGroupPasses } from "@/lib/core/groupPasses";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { promoteFromWaitlistForUser } from "@/lib/core/rsvpLifecycle";
import { deleteRsvpForUser, restoreRsvpForUser } from "@/lib/core/rsvpAdmin";
import { GROUP_NOT_ENDED, removeGroupPersonalData } from "@/lib/core/groupPersonalData";
import { updateEvent } from "@/app/actions/event";

/*
 * Capacity and data-integrity guards around walk-in entry
 * (docs/EVENT_GROUPS.md, "Walk-in entry" and "Locking"): an audited capacity
 * override never blocks unrelated edits or lets the waitlist overfill the
 * event; the places held for walk-ins stay below the capacity; a freed place
 * moves the waitlist only when there is real room; staff confirmations of
 * online registrations respect the online share; and the races between
 * walk-ins, bookings and undo never oversell.
 */

const suffix = randomUUID().replaceAll("-", "");
let organisationId = "";
let orgSlug = "";
let ownerId = "";
let groupId = "";
let sequence = 0;

type EventOptions = { capacity?: number | null; entryMode?: EventEntryMode; walkInPlaces?: number | null; group?: string };

async function makeEvent(label: string, options: EventOptions = {}) {
  const start = new Date(Date.now() + 2 * 60 * 60 * 1000);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Capacity ${label}`,
      slug: `cap-${label}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 6 * 60 * 60 * 1000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity === undefined ? 3 : options.capacity,
      eventGroupId: options.group ?? groupId,
      groupRole: EventGroupRole.ACTIVITY,
      entryMode: options.entryMode ?? EventEntryMode.BOTH,
      walkInPlaces: options.walkInPlaces ?? null,
      page: { create: { isPublished: true } },
    },
  });
}

async function makePass(name: string, group = groupId) {
  sequence += 1;
  const booking = await prisma.passBooking.create({
    data: { eventGroupId: group, contactName: name, contactEmail: `cap-${sequence}-${suffix}@example.test`, manageTokenHash: `cap-hash-${sequence}-${suffix}` },
  });
  return prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group, name, scanCode: generateScanCode(), viewToken: generateViewToken() } });
}

/** An online (not walk-in) pass registration. */
async function online(eventId: string, status: RsvpStatus = RsvpStatus.CONFIRMED, name = "Online") {
  const pass = await makePass(name);
  return prisma.rSVP.create({ data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: pass.name, guestEmail: `o-${pass.id}@example.test`, status } });
}

async function walkIn(eventId: string, options: { override?: boolean } = {}) {
  const pass = await makePass("Walker");
  const result = await admitWalkInForUser(ownerId, { organisationSlug: orgSlug, eventId, rawInput: pass.scanCode, ...(options.override ? { overrideCapacity: true } : {}) });
  if (!result.ok || !result.data) throw new Error(`walk-in failed: ${result.ok ? "no data" : result.error}`);
  return result.data.rsvpId;
}

const confirmed = (eventId: string) => prisma.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED, isCrew: false } });
const confirmedOnline = (eventId: string) => prisma.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED, isCrew: false, isWalkIn: false } });
const waitlisted = (eventId: string) => prisma.rSVP.count({ where: { eventId, status: RsvpStatus.WAITLISTED } });

function editInput(event: { id: string; title: string; startDateTime: Date; endDateTime: Date }, overrides: Record<string, unknown>) {
  return {
    organisationSlug: orgSlug,
    eventId: event.id,
    title: event.title,
    startDateTime: event.startDateTime.toISOString(),
    endDateTime: event.endDateTime.toISOString(),
    timezone: "UTC",
    location: "Main hall",
    status: "PUBLISHED",
    privacyType: "PUBLIC",
    ...overrides,
  };
}

beforeAll(async () => {
  orgSlug = `cap-${suffix}`;
  const owner = await prisma.user.create({ data: { email: `cap-owner-${suffix}@example.test`, name: "Capacity Owner", emailVerified: new Date() } });
  ownerId = owner.id;
  const org = await prisma.organisation.create({ data: { name: `Capacity ${suffix}`, slug: orgSlug, memberships: { create: [{ userId: ownerId, role: MembershipRole.OWNER }] } } });
  organisationId = org.id;
  const span = { startDateTime: new Date(Date.now() - 24 * 60 * 60 * 1000), endDateTime: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000), timezone: "UTC" };
  groupId = (await prisma.eventGroup.create({ data: { organisationId, title: "Capacity day", slug: `capday-${suffix}`, isPublished: true, ...span } })).id;
  identity.id = ownerId;
});

afterAll(async () => {
  if (organisationId) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null, entryMode: EventEntryMode.REGISTRATION_ONLY, walkInPlaces: null } });
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

describe("editing an event after a capacity override", () => {
  it("saves an edit that keeps the capacity, but still refuses lowering it below the places taken", async () => {
    const event = await makeEvent("edit", { capacity: 2, entryMode: EventEntryMode.WALK_IN });
    await walkIn(event.id);
    await walkIn(event.id);
    await walkIn(event.id, { override: true });
    expect(await confirmed(event.id)).toBe(3);

    expect(await updateEvent(editInput(event, { title: "Renamed", capacity: 2 }))).toEqual({ ok: true });
    await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ title: "Renamed", capacity: 2 });

    expect(await updateEvent(editInput(event, { capacity: 1 }))).toEqual({ ok: false, error: "Capacity cannot be lower than the current confirmed attendance." });
    // Raising it is fine; lowering it again below the places taken is not.
    expect(await updateEvent(editInput(event, { capacity: 4 }))).toEqual({ ok: true });
    expect(await updateEvent(editInput(event, { capacity: 2 }))).toEqual({ ok: false, error: "Capacity cannot be lower than the current confirmed attendance." });
    await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ capacity: 4 });
  });

  it("refuses setting a capacity below the places taken on an event that had none", async () => {
    const event = await makeEvent("edit-unlimited", { capacity: null, entryMode: EventEntryMode.WALK_IN });
    await walkIn(event.id);
    await walkIn(event.id);
    expect(await updateEvent(editInput(event, { capacity: 1 }))).toMatchObject({ ok: false });
    expect(await updateEvent(editInput(event, { capacity: 2 }))).toEqual({ ok: true });
  });
});

describe("places held for walk-ins stay below the capacity", () => {
  it("refuses a capacity at or below the held places, or removing it, while walk-ins are held", async () => {
    const event = await makeEvent("hold", { capacity: 8, walkInPlaces: 5 });
    const message = "This event holds 5 places for walk-ins, so its capacity must be more than 5. Lower the places held for walk-ins in Check-in settings first.";
    expect(await updateEvent(editInput(event, { capacity: 5 }))).toEqual({ ok: false, error: message });
    expect(await updateEvent(editInput(event, { capacity: 3 }))).toEqual({ ok: false, error: message });
    expect(await updateEvent(editInput(event, {}))).toEqual({ ok: false, error: message });
    await expect(prisma.event.findUniqueOrThrow({ where: { id: event.id } })).resolves.toMatchObject({ capacity: 8 });
    expect(await updateEvent(editInput(event, { capacity: 6 }))).toEqual({ ok: true });

    // Without held places, or outside a group (registration only), nothing changes.
    const noHold = await makeEvent("no-hold", { capacity: 8 });
    expect(await updateEvent(editInput(noHold, {}))).toEqual({ ok: true });
  });
});

describe("a freed place moves the waitlist only when there is room", () => {
  it("does not promote after a cancellation while an override keeps the event over capacity", async () => {
    const event = await makeEvent("cancel-over", { capacity: 2, entryMode: EventEntryMode.BOTH, walkInPlaces: null });
    const first = await online(event.id);
    await online(event.id);
    const waiting = await online(event.id, RsvpStatus.WAITLISTED, "Waiting");
    await walkIn(event.id, { override: true });
    expect(await confirmed(event.id)).toBe(3);

    expect(await cancelRsvpForUser(null, { checkInToken: first.checkInToken })).toEqual({ ok: true, data: { cancelled: true } });
    expect(await confirmed(event.id)).toBe(2);
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).resolves.toMatchObject({ status: RsvpStatus.WAITLISTED });
  });

  it("still promotes one-out, one-in", async () => {
    const event = await makeEvent("cancel-normal", { capacity: 2 });
    const first = await online(event.id);
    await online(event.id);
    const waiting = await online(event.id, RsvpStatus.WAITLISTED, "Waiting");
    expect((await cancelRsvpForUser(null, { checkInToken: first.checkInToken })).ok).toBe(true);
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).resolves.toMatchObject({ status: RsvpStatus.CONFIRMED });
    expect(await confirmed(event.id)).toBe(2);
    expect(await prisma.outboxMessage.count({ where: { kind: "rsvp-status", payload: { path: ["checkInToken"], equals: waiting.checkInToken } } })).toBe(1);
  });

  it("promotes the waitlist when an undone walk-in frees a place and the online share has room", async () => {
    // Capacity 3, one held: online share 2. One online and two walk-ins fill it.
    const event = await makeEvent("undo-promote", { capacity: 3, walkInPlaces: 1 });
    await online(event.id);
    const walker = await walkIn(event.id);
    await walkIn(event.id);
    const waiting = await online(event.id, RsvpStatus.WAITLISTED, "Waiting");

    expect(await undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: walker })).toEqual({ ok: true, data: { walkInRemoved: true } });
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).resolves.toMatchObject({ status: RsvpStatus.CONFIRMED });
    expect(await confirmed(event.id)).toBe(3);
  });

  it("keeps the waitlist when the online share is used up, and in walk-in only events", async () => {
    const both = await makeEvent("undo-share-full", { capacity: 3, walkInPlaces: 1 });
    await online(both.id);
    await online(both.id);
    const walker = await walkIn(both.id);
    const waiting = await online(both.id, RsvpStatus.WAITLISTED, "Waiting");
    expect((await undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: both.id, rsvpId: walker })).ok).toBe(true);
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).resolves.toMatchObject({ status: RsvpStatus.WAITLISTED });
    expect(await confirmed(both.id)).toBe(2);

    const walkOnly = await makeEvent("undo-walk-only", { capacity: 1, entryMode: EventEntryMode.WALK_IN });
    const door = await walkIn(walkOnly.id);
    const left = await online(walkOnly.id, RsvpStatus.WAITLISTED, "Old waitlist");
    expect((await undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: walkOnly.id, rsvpId: door })).ok).toBe(true);
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: left.id } })).resolves.toMatchObject({ status: RsvpStatus.WAITLISTED });
    expect(await confirmed(walkOnly.id)).toBe(0);
  });
});

describe("staff confirmations of online registrations respect the held places", () => {
  it("refuses promoting past the online share, while free places are held for walk-ins", async () => {
    const event = await makeEvent("promote-share", { capacity: 3, walkInPlaces: 1 });
    await online(event.id);
    await online(event.id);
    const waiting = await online(event.id, RsvpStatus.WAITLISTED, "Waiting");
    const refused = await promoteFromWaitlistForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: waiting.id });
    expect(refused).toEqual({ ok: false, error: "Event is still at capacity, or only places held for walk-ins are left." });
    await expect(prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).resolves.toMatchObject({ status: RsvpStatus.WAITLISTED });

    // The held place still takes a walk-in; an event without held places promotes as before.
    await walkIn(event.id);
    const plain = await makeEvent("promote-plain", { capacity: 3 });
    await online(plain.id);
    await online(plain.id);
    const next = await online(plain.id, RsvpStatus.WAITLISTED, "Next");
    expect(await promoteFromWaitlistForUser(ownerId, { organisationSlug: orgSlug, eventId: plain.id, rsvpId: next.id })).toEqual({ ok: true });
  });

  it("refuses restoring a deleted online registration into places held for walk-ins", async () => {
    const event = await makeEvent("restore-share", { capacity: 3, walkInPlaces: 1 });
    const deletedOne = await online(event.id);
    await online(event.id);
    const deleted = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: deletedOne.id });
    if (!deleted.ok || !deleted.data) throw new Error("delete failed");
    await online(event.id);
    const restored = await restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: deleted.data.undoId });
    expect(restored.ok).toBe(false);
    expect(await confirmedOnline(event.id)).toBe(2);
  });
});

describe("races between walk-ins, bookings and undo", () => {
  it("never exceeds the capacity or the online share when walk-ins and bookings arrive together", async () => {
    const event = await makeEvent("race-both", { capacity: 6, walkInPlaces: 2 });
    const passes = await Promise.all(Array.from({ length: 6 }, (_, index) => makePass(`Racer ${index}`)));
    const bookings = Array.from({ length: 6 }, (_, index) =>
      bookGroupPasses(
        { orgSlug, groupSlug: `capday-${suffix}`, contactName: `Booker ${index}`, contactEmail: `race-${index}-${suffix}@example.test`, people: [{ name: `Booker ${index}`, eventIds: [event.id] }] },
        { userId: null },
      ),
    );
    const walkIns = passes.map((pass) => admitWalkIn(event.id, pass.scanCode, { kind: "desk", userId: ownerId }, { overrideCapacity: false, day: null, source: "online" }));
    const [booked, admitted] = await Promise.all([Promise.all(bookings), Promise.all(walkIns)]);
    for (const result of booked) expect(result.ok).toBe(true);
    for (const result of admitted) expect(["added", "full"]).toContain(result.state);
    expect(await confirmed(event.id)).toBeLessThanOrEqual(6);
    expect(await confirmedOnline(event.id)).toBeLessThanOrEqual(4);
    // Every booking either got a place or waits; nobody is lost.
    expect((await confirmedOnline(event.id)) + (await waitlisted(event.id))).toBe(6);
  });

  it("never admits more than the capacity when an undone walk-in races new admissions", async () => {
    for (let round = 0; round < 3; round += 1) {
      const event = await makeEvent(`race-undo-${round}`, { capacity: 1, entryMode: EventEntryMode.WALK_IN });
      const first = await walkIn(event.id);
      const next = await Promise.all([makePass("Next A"), makePass("Next B")]);
      const [undone, ...admitted] = await Promise.all([
        undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: first }),
        ...next.map((pass) => admitWalkIn(event.id, pass.scanCode, { kind: "desk", userId: ownerId }, { overrideCapacity: false, day: null, source: "online" })),
      ]);
      expect(undone).toEqual({ ok: true, data: { walkInRemoved: true } });
      expect(admitted.filter((result) => result.state === "added").length).toBeLessThanOrEqual(1);
      expect(await confirmed(event.id)).toBeLessThanOrEqual(1);
    }
  });

  it("never overfills the online share when undone walk-ins promote the waitlist together", async () => {
    // Capacity 4, one held: online share 3. Two online and two walk-ins fill it; two wait.
    const event = await makeEvent("race-promote", { capacity: 4, walkInPlaces: 1 });
    await online(event.id);
    await online(event.id);
    const walkers = [await walkIn(event.id), await walkIn(event.id)];
    await online(event.id, RsvpStatus.WAITLISTED, "Waiting 1");
    await online(event.id, RsvpStatus.WAITLISTED, "Waiting 2");
    const results = await Promise.all(walkers.map((rsvpId) => undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId })));
    for (const result of results) expect(result).toEqual({ ok: true, data: { walkInRemoved: true } });
    expect(await confirmedOnline(event.id)).toBe(3);
    expect(await waitlisted(event.id)).toBe(1);
  });
});

describe("removing personal details waits for a concurrent end-date change", () => {
  it("refuses when an event's end moves into the future while the removal waits", async () => {
    const past = { startDateTime: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000), endDateTime: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), timezone: "UTC" };
    const ended = await prisma.eventGroup.create({ data: { organisationId, title: "Ended day", slug: `ended-${suffix}`, ...past } });
    const event = await prisma.event.create({
      data: { organisationId, title: "Ended activity", slug: `ended-act-${suffix}`, ...past, status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, eventGroupId: ended.id, groupRole: EventGroupRole.ACTIVITY },
    });
    const ctx = { organisationId, actorUserId: ownerId };

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let lockedResolve!: () => void;
    const locked = new Promise<void>((resolve) => (lockedResolve = resolve));
    const extend = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE`;
        await tx.event.update({ where: { id: event.id }, data: { endDateTime: new Date(Date.now() + 24 * 60 * 60 * 1000) } });
        lockedResolve();
        await gate;
      },
      { timeout: 20_000 },
    );
    await locked;
    const removal = removeGroupPersonalData(ctx, ended.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await extend;
    expect(await removal).toEqual({ ok: false, error: GROUP_NOT_ENDED });

    // Once everything has ended again, removal works.
    await prisma.event.update({ where: { id: event.id }, data: { endDateTime: past.endDateTime } });
    expect(await removeGroupPersonalData(ctx, ended.id)).toMatchObject({ ok: true });
  });
});
