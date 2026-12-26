import { randomUUID } from "node:crypto";
import { EventEntryMode, EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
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

import { prisma } from "@/lib/db";
import { currentCheckInDay } from "@/lib/checkInDays";
import { generateScanCode, generateViewToken } from "@/lib/passTokens";
import { admitWalkInForUser, checkInByTokenForUser, downloadOfflineCheckInRosterForUser, previewCheckInByTokenForUser, previewWalkInForUser, undoCheckInForUser } from "@/lib/core/checkin";
import { admitWalkIn } from "@/lib/core/walkInEntry";
import { setEntryModeForUser, setStationWalkInsForUser } from "@/lib/core/walkInSettings";
import { bookGroupPasses, loadPublicGroup } from "@/lib/core/groupPasses";
import { setEventGroupPublished } from "@/lib/core/eventGroups";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";

/*
 * Walk-in entry (docs/EVENT_GROUPS.md, "Walk-in entry"): a pass scanned at an
 * event that takes walk-ins adds the person and checks them in, under the
 * Event row lock, never past capacity without an audited override.
 */

const suffix = randomUUID().replaceAll("-", "");
let organisationId = "";
let otherOrganisationId = "";
let orgSlug = "";
let ownerId = "";
let staffId = "";
let groupId = "";
let otherGroupId = "";
let sequence = 0;

async function makeEvent(label: string, options: { groupId?: string | null; organisationId?: string; capacity?: number | null; entryMode?: EventEntryMode; walkInPlaces?: number | null; pin?: boolean; stationAdmit?: boolean; stationOverride?: boolean; status?: EventStatus } = {}) {
  const start = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const group = options.groupId === undefined ? groupId : options.groupId;
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? organisationId,
      title: `Walk-in ${label}`,
      slug: `walk-${label}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 6 * 60 * 60 * 1000),
      timezone: "UTC",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity === undefined ? 20 : options.capacity,
      eventGroupId: group,
      groupRole: group ? EventGroupRole.ACTIVITY : null,
      entryMode: options.entryMode ?? EventEntryMode.WALK_IN,
      walkInPlaces: options.walkInPlaces ?? null,
      stationCanAdmitWalkIns: options.stationAdmit ?? false,
      stationCanOverrideCapacity: options.stationOverride ?? false,
      checkInStationPinHash: options.pin ? "$2a$12$placeholderplaceholderplaceholderplaceholderpla" : null,
      page: { create: { isPublished: true } },
    },
  });
  return event;
}

async function makePass(group: string, name: string) {
  sequence += 1;
  const booking = await prisma.passBooking.create({
    data: { eventGroupId: group, contactName: name, contactEmail: `walk-${sequence}-${suffix}@example.test`, manageTokenHash: `walk-hash-${sequence}-${suffix}` },
  });
  return prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group, name, scanCode: generateScanCode(), viewToken: generateViewToken() } });
}

async function fill(eventId: string, count: number, options: { walkIn?: boolean } = {}) {
  for (let index = 0; index < count; index += 1) {
    const pass = await makePass(groupId, `Filler ${index}`);
    await prisma.rSVP.create({ data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: pass.name, guestEmail: `f-${pass.id}@example.test`, status: RsvpStatus.CONFIRMED, isWalkIn: options.walkIn ?? false } });
  }
}

const desk = (eventId: string, rawInput: string, extra: Record<string, unknown> = {}) => ({ organisationSlug: orgSlug, eventId, rawInput, ...extra });
const confirmedCount = (eventId: string) => prisma.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED, isCrew: false } });

beforeAll(async () => {
  orgSlug = `walk-${suffix}`;
  const owner = await prisma.user.create({ data: { email: `walk-owner-${suffix}@example.test`, name: "Walk Owner", emailVerified: new Date() } });
  ownerId = owner.id;
  const staff = await prisma.user.create({ data: { email: `walk-staff-${suffix}@example.test`, name: "Walk Staff", emailVerified: new Date() } });
  staffId = staff.id;
  const org = await prisma.organisation.create({
    data: { name: `Walk ${suffix}`, slug: orgSlug, memberships: { create: [{ userId: ownerId, role: MembershipRole.OWNER }, { userId: staffId, role: MembershipRole.MEMBER }] } },
  });
  organisationId = org.id;
  const other = await prisma.organisation.create({ data: { name: `Walk other ${suffix}`, slug: `walk-other-${suffix}` } });
  otherOrganisationId = other.id;
  const span = { startDateTime: new Date(Date.now() - 24 * 60 * 60 * 1000), endDateTime: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000), timezone: "UTC" };
  groupId = (await prisma.eventGroup.create({ data: { organisationId, title: "Open day", slug: `open-${suffix}`, ...span } })).id;
  otherGroupId = (await prisma.eventGroup.create({ data: { organisationId: otherOrganisationId, title: "Other open day", slug: `other-${suffix}`, ...span } })).id;
  identity.id = ownerId;
});

afterAll(async () => {
  for (const id of [organisationId, otherOrganisationId]) {
    if (!id) continue;
    await prisma.rSVP.deleteMany({ where: { event: { organisationId: id } } });
    await prisma.event.updateMany({ where: { organisationId: id }, data: { eventGroupId: null, groupRole: null, entryMode: EventEntryMode.REGISTRATION_ONLY, walkInPlaces: null } });
    await prisma.organisation.deleteMany({ where: { id } });
  }
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, staffId].filter(Boolean) } } });
  await prisma.$disconnect();
});

describe("walk-in admission at the desk", () => {
  it("adds and checks in a pass holder in one step, and a second scan is 'already checked in'", async () => {
    const event = await makeEvent("basic");
    const pass = await makePass(groupId, "Ada Walker");

    const ordinary = await previewCheckInByTokenForUser(ownerId, desk(event.id, pass.scanCode));
    expect(ordinary).toMatchObject({ ok: false, code: "NOT_REGISTERED" });
    const preview = await previewWalkInForUser(ownerId, desk(event.id, pass.scanCode));
    expect(preview).toEqual({ ok: true, data: { name: "Ada Walker", registration: "none", placesTaken: 0, capacity: 20, full: false, canOverride: true } });

    const first = await admitWalkInForUser(ownerId, desk(event.id, pass.scanCode));
    expect(first.ok && first.data).toMatchObject({ walkIn: "added", alreadyCheckedIn: false, status: "CONFIRMED", placesTaken: 1, capacity: 20, displayName: "Ada Walker" });
    const rsvp = await prisma.rSVP.findUniqueOrThrow({ where: { eventId_passId: { eventId: event.id, passId: pass.id } } });
    expect(rsvp).toMatchObject({ isWalkIn: true, status: RsvpStatus.CONFIRMED, attendeeKey: `pass:${pass.id}`, isCrew: false });
    expect(rsvp.checkedInAt).not.toBeNull();
    expect(await prisma.checkInEvent.count({ where: { rsvpId: rsvp.id, action: "CHECKED_IN" } })).toBe(1);

    const again = await admitWalkInForUser(ownerId, desk(event.id, pass.scanCode));
    expect(again.ok && again.data).toMatchObject({ walkIn: null, alreadyCheckedIn: true, rsvpId: rsvp.id });
    // The ordinary scan now finds the registration too.
    const scan = await checkInByTokenForUser(ownerId, desk(event.id, pass.scanCode));
    expect(scan.ok && scan.data).toMatchObject({ rsvpId: rsvp.id, alreadyCheckedIn: true });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, passId: pass.id } })).toBe(1);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: rsvp.id, action: "CHECKED_IN" } })).toBe(1);
  });

  it("admits exactly 5 of 10 simultaneous scans when 5 places are left", async () => {
    const event = await makeEvent("race", { capacity: 20 });
    await fill(event.id, 15);
    const passes = await Promise.all(Array.from({ length: 10 }, (_, index) => makePass(groupId, `Racer ${index}`)));
    const results = await Promise.all(passes.map((pass) => admitWalkIn(event.id, pass.scanCode, { kind: "desk", userId: ownerId }, { overrideCapacity: false, day: null, source: "online" })));
    expect(results.filter((result) => result.state === "added")).toHaveLength(5);
    expect(results.filter((result) => result.state === "full")).toHaveLength(5);
    expect(await confirmedCount(event.id)).toBe(20);
    expect(await prisma.rSVP.count({ where: { eventId: event.id, isWalkIn: true, checkedInAt: { not: null } } })).toBe(5);
  });

  it("creates one registration and one check-in when two devices scan the same pass at once", async () => {
    const event = await makeEvent("double");
    const pass = await makePass(groupId, "Bo Twice");
    const results = await Promise.all(Array.from({ length: 4 }, () => admitWalkIn(event.id, pass.scanCode, { kind: "desk", userId: ownerId }, { overrideCapacity: false, day: null, source: "online" })));
    expect(results.filter((result) => result.state === "added")).toHaveLength(1);
    expect(results.filter((result) => result.state === "already-checked-in")).toHaveLength(3);
    const rows = await prisma.rSVP.findMany({ where: { eventId: event.id, passId: pass.id } });
    expect(rows).toHaveLength(1);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: rows[0]!.id, action: "CHECKED_IN" } })).toBe(1);
  });

  it("answers Full with the count and creates nothing, unless a registration manager overrides (audited)", async () => {
    const event = await makeEvent("full", { capacity: 3 });
    await fill(event.id, 3);
    const pass = await makePass(groupId, "Cy Late");

    const preview = await previewWalkInForUser(ownerId, desk(event.id, pass.scanCode));
    expect(preview.ok && preview.data).toMatchObject({ full: true, placesTaken: 3, capacity: 3, canOverride: true });
    const refused = await admitWalkInForUser(ownerId, desk(event.id, pass.scanCode));
    expect(refused).toEqual({ ok: false, error: "Full: 3 of 3 places taken.", code: "CAPACITY_FULL" });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, passId: pass.id } })).toBe(0);

    // A member with only the CHECK_IN grant sees Full without the override,
    // and the server refuses an override it sends anyway: nothing is created.
    const collaborator = await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: staffId, permissions: ["CHECK_IN"] } });
    const staffPreview = await previewWalkInForUser(staffId, desk(event.id, pass.scanCode));
    expect(staffPreview.ok && staffPreview.data).toMatchObject({ full: true, canOverride: false });
    const forced = await admitWalkInForUser(staffId, desk(event.id, pass.scanCode, { overrideCapacity: true }));
    expect(forced).toEqual({ ok: false, error: "Full: 3 of 3 places taken.", code: "CAPACITY_FULL" });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, passId: pass.id } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { organisationId, action: "EVENT_WALK_IN_CAPACITY_OVERRIDE", metadata: { path: ["eventId"], equals: event.id } } })).toBe(0);

    // With MANAGE_REGISTRATIONS as well, the same collaborator may override.
    await prisma.eventCollaborator.update({ where: { id: collaborator.id }, data: { permissions: ["CHECK_IN", "MANAGE_REGISTRATIONS"] } });
    expect(await previewWalkInForUser(staffId, desk(event.id, pass.scanCode))).toMatchObject({ ok: true, data: { full: true, canOverride: true } });
    const overridden = await admitWalkInForUser(staffId, desk(event.id, pass.scanCode, { overrideCapacity: true }));
    expect(overridden.ok && overridden.data).toMatchObject({ walkIn: "added", placesTaken: 4, capacity: 3 });
    const audit = await prisma.auditEvent.findFirst({ where: { organisationId, action: "EVENT_WALK_IN_CAPACITY_OVERRIDE", targetId: overridden.ok ? overridden.data!.rsvpId : "" } });
    expect(audit).toMatchObject({ actorUserId: staffId });
    expect(audit?.metadata).toMatchObject({ eventId: event.id, placesTaken: 3, capacity: 3, viaStation: false });
    expect(JSON.stringify(audit?.metadata)).not.toContain(pass.scanCode);

    // An organisation owner (no grant needed) may override too.
    const another = await makePass(groupId, "Cy Later");
    const byOwner = await admitWalkInForUser(ownerId, desk(event.id, another.scanCode, { overrideCapacity: true }));
    expect(byOwner.ok && byOwner.data).toMatchObject({ walkIn: "added", placesTaken: 5, capacity: 3 });
    expect(await prisma.auditEvent.findFirst({ where: { organisationId, action: "EVENT_WALK_IN_CAPACITY_OVERRIDE", targetId: byOwner.ok ? byOwner.data!.rsvpId : "" } })).toMatchObject({ actorUserId: ownerId });
  });

  it("lets a CHECK_IN-only member add walk-ins while there is room", async () => {
    const event = await makeEvent("room-staff", { capacity: 5 });
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: staffId, permissions: ["CHECK_IN"] } });
    const pass = await makePass(groupId, "Ro Room");
    expect(await previewWalkInForUser(staffId, desk(event.id, pass.scanCode))).toMatchObject({ ok: true, data: { full: false, canOverride: false } });
    const added = await admitWalkInForUser(staffId, desk(event.id, pass.scanCode));
    expect(added.ok && added.data).toMatchObject({ walkIn: "added", placesTaken: 1, capacity: 5 });
  });

  it("checks the override grant under the Event lock: a direct core call by a CHECK_IN-only member is refused", async () => {
    const event = await makeEvent("core-staff", { capacity: 1 });
    await fill(event.id, 1);
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: staffId, permissions: ["CHECK_IN"] } });
    const pass = await makePass(groupId, "Co Core");
    const outcome = await admitWalkIn(event.id, pass.scanCode, { kind: "desk", userId: staffId }, { overrideCapacity: true, day: null, source: "online" });
    expect(outcome).toEqual({ state: "full", placesTaken: 1, capacity: 1 });
    expect(await confirmedCount(event.id)).toBe(1);
  });

  it("confirms and checks in a waitlisted pass holder while there is room", async () => {
    const event = await makeEvent("waitlist", { capacity: 2, entryMode: EventEntryMode.BOTH });
    const pass = await makePass(groupId, "Di Waiting");
    const waiting = await prisma.rSVP.create({ data: { eventId: event.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: pass.name, guestEmail: `w-${pass.id}@example.test`, status: RsvpStatus.WAITLISTED } });

    const preview = await previewCheckInByTokenForUser(ownerId, desk(event.id, pass.scanCode));
    expect(preview.ok && preview.data).toMatchObject({ status: "WAITLISTED", walkInPromotion: { registration: "waitlisted", full: false } });
    const admitted = await admitWalkInForUser(ownerId, desk(event.id, pass.scanCode));
    expect(admitted.ok && admitted.data).toMatchObject({ walkIn: "promoted", rsvpId: waiting.id, status: "CONFIRMED" });
    const row = await prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } });
    expect(row).toMatchObject({ status: RsvpStatus.CONFIRMED, isWalkIn: false });
    expect(row.checkedInAt).not.toBeNull();

    // Full: a waitlisted person stays waitlisted.
    await fill(event.id, 1);
    const second = await makePass(groupId, "Ed Waiting");
    await prisma.rSVP.create({ data: { eventId: event.id, passId: second.id, attendeeKey: `pass:${second.id}`, guestName: second.name, guestEmail: `w-${second.id}@example.test`, status: RsvpStatus.WAITLISTED } });
    expect(await admitWalkInForUser(ownerId, desk(event.id, second.scanCode))).toMatchObject({ ok: false, code: "CAPACITY_FULL" });
    expect(await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, passId: second.id } })).toMatchObject({ status: RsvpStatus.WAITLISTED, checkedInAt: null });
  });

  it("never adds anyone by scan at a registration-only event", async () => {
    const event = await makeEvent("regonly", { entryMode: EventEntryMode.REGISTRATION_ONLY, pin: true, stationAdmit: true });
    const pass = await makePass(groupId, "Fi Regonly");
    expect(await previewWalkInForUser(ownerId, desk(event.id, pass.scanCode))).toMatchObject({ ok: false, code: "NOT_REGISTERED" });
    expect(await admitWalkInForUser(ownerId, desk(event.id, pass.scanCode))).toMatchObject({ ok: false, code: "NOT_REGISTERED" });
    expect(await admitWalkInForUser(ownerId, desk(event.id, pass.scanCode, { overrideCapacity: true }))).toMatchObject({ ok: false, code: "NOT_REGISTERED" });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
  });

  it("refuses passes from another group or organisation, and events outside a group", async () => {
    const event = await makeEvent("isolation");
    const foreign = await makePass(otherGroupId, "Gil Foreign");
    expect(await admitWalkInForUser(ownerId, desk(event.id, foreign.scanCode))).toEqual({ ok: false, error: "No matching ticket found." });
    expect(await previewWalkInForUser(ownerId, desk(event.id, foreign.scanCode))).toMatchObject({ ok: false, code: "NOT_REGISTERED" });
    // An event outside any group never adds anyone by a pass scan (it uses Add walk-in, docs/FEATURES.md).
    const loose = await makeEvent("loose", { groupId: null, entryMode: EventEntryMode.WALK_IN });
    const pass = await makePass(groupId, "Hu Loose");
    expect(await admitWalkInForUser(ownerId, desk(loose.id, pass.scanCode))).toEqual({ ok: false, error: "No matching ticket found." });
    // Another organisation's member can't reach this event at all.
    const outsider = await prisma.user.create({ data: { email: `walk-outsider-${suffix}@example.test` } });
    await prisma.membership.create({ data: { userId: outsider.id, organisationId: otherOrganisationId, role: MembershipRole.OWNER } });
    const denied = await admitWalkInForUser(outsider.id, desk(event.id, pass.scanCode));
    expect(denied.ok).toBe(false);
    expect(await prisma.rSVP.count({ where: { eventId: { in: [event.id, loose.id] } } })).toBe(0);
    await prisma.user.delete({ where: { id: outsider.id } });
  });
});

describe("undoing a walk-in", () => {
  it("removes the check-in and the walk-in registration, freeing the place", async () => {
    const event = await makeEvent("undo", { capacity: 1 });
    const pass = await makePass(groupId, "Ivy Undo");
    const added = await admitWalkInForUser(ownerId, desk(event.id, pass.scanCode));
    expect(added.ok).toBe(true);
    const rsvpId = added.ok ? added.data!.rsvpId : "";
    const late = await makePass(groupId, "Jo Next");
    expect(await admitWalkInForUser(ownerId, desk(event.id, late.scanCode))).toMatchObject({ code: "CAPACITY_FULL" });

    const undone = await undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId });
    expect(undone).toEqual({ ok: true, data: { walkInRemoved: true } });
    expect(await prisma.rSVP.findUnique({ where: { id: rsvpId } })).toBeNull();
    expect(await prisma.auditEvent.count({ where: { organisationId, action: "EVENT_WALK_IN_REMOVED", targetId: rsvpId } })).toBe(1);
    const next = await admitWalkInForUser(ownerId, desk(event.id, late.scanCode));
    expect(next.ok && next.data).toMatchObject({ walkIn: "added", placesTaken: 1 });
  });

  it("keeps an online registration when its check-in is undone", async () => {
    const event = await makeEvent("undo-online", { entryMode: EventEntryMode.BOTH });
    const pass = await makePass(groupId, "Kit Online");
    const rsvp = await prisma.rSVP.create({ data: { eventId: event.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: pass.name, guestEmail: `o-${pass.id}@example.test` } });
    await checkInByTokenForUser(ownerId, desk(event.id, pass.scanCode));
    const undone = await undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: rsvp.id });
    expect(undone).toEqual({ ok: true, data: { walkInRemoved: false } });
    expect(await prisma.rSVP.findUnique({ where: { id: rsvp.id } })).toMatchObject({ checkedInAt: null, status: RsvpStatus.CONFIRMED });
  });
});

describe("walk-ins with separate check-in for each day", () => {
  it("checks a walk-in in for today only, and removes it when today's check-in is undone", async () => {
    const event = await makeEvent("daily");
    const start = new Date(Date.now() - 26 * 60 * 60 * 1000);
    const updated = await prisma.event.update({ where: { id: event.id }, data: { dailyCheckIn: true, startDateTime: start, endDateTime: new Date(Date.now() + 26 * 60 * 60 * 1000) } });
    const pass = await makePass(groupId, "Nia Daily");
    const added = await admitWalkInForUser(ownerId, desk(event.id, pass.scanCode));
    // Today's number depends on the hour (day 1 starts on the start's calendar
    // date, operating days at 04:00), so it is read from the same helper.
    expect(added.ok && added.data).toMatchObject({ walkIn: "added", checkInDay: { number: currentCheckInDay(updated).number } });
    const rsvpId = added.ok ? added.data!.rsvpId : "";
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId } })).toBe(1);
    const day = added.ok ? added.data!.checkInDay!.date : "";
    expect(await undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId, day })).toEqual({ ok: true, data: { walkInRemoved: true } });
    expect(await prisma.rSVP.findUnique({ where: { id: rsvpId } })).toBeNull();
  });
});

describe("registration and walk-in (BOTH)", () => {
  it("stops online registration at capacity minus the held places, while walk-ins use any free place", async () => {
    const event = await makeEvent("both", { capacity: 4, entryMode: EventEntryMode.BOTH, walkInPlaces: 2 });
    await prisma.eventGroup.update({ where: { id: groupId }, data: { isPublished: true } });
    const book = (index: number) =>
      bookGroupPasses(
        { orgSlug, groupSlug: `open-${suffix}`, contactName: `Online ${index}`, contactEmail: `online-${index}-${suffix}@example.test`, people: [{ name: `Online ${index}`, eventIds: [event.id] }] },
        { userId: null },
      );
    expect(await book(1)).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [] } });
    expect(await book(2)).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [] } });
    const group = await loadPublicGroup(orgSlug, `open-${suffix}`);
    expect(group?.events.find((row) => row.id === event.id)).toMatchObject({ placesLeft: 0, full: true, noRegistration: false });
    expect(await book(3)).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [event.title] } });

    const walkers = await Promise.all([1, 2, 3].map((index) => makePass(groupId, `Walker ${index}`)));
    expect(await admitWalkInForUser(ownerId, desk(event.id, walkers[0]!.scanCode))).toMatchObject({ ok: true, data: { walkIn: "added" } });
    expect(await admitWalkInForUser(ownerId, desk(event.id, walkers[1]!.scanCode))).toMatchObject({ ok: true, data: { walkIn: "added", placesTaken: 4 } });
    expect(await admitWalkInForUser(ownerId, desk(event.id, walkers[2]!.scanCode))).toMatchObject({ ok: false, code: "CAPACITY_FULL" });
  });

  it("needs a place for every person in a booking within the online share, never splitting it", async () => {
    const span = { startDateTime: new Date(Date.now() - 24 * 60 * 60 * 1000), endDateTime: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000), timezone: "UTC" };
    const family = await prisma.eventGroup.create({ data: { organisationId, title: "Family day", slug: `family-${suffix}`, allowChildren: true, maxChildrenPerRegistration: 3, isPublished: true, ...span } });
    const event = await makeEvent("both-family", { groupId: family.id, capacity: 5, entryMode: EventEntryMode.BOTH, walkInPlaces: 2 });
    const book = (label: string, names: string[]) =>
      bookGroupPasses(
        { orgSlug, groupSlug: `family-${suffix}`, contactName: names[0], contactEmail: `${label}-${suffix}@example.test`, guardianConsent: true, people: names.map((name) => ({ name, eventIds: [event.id] })) },
        { userId: null },
      );
    // Online share is 5 - 2 = 3. Two people fit; then one place is left online,
    // so a family of two is refused as a whole, even though the event has 3 free places.
    expect(await book("first", ["Ann One", "Ben One"])).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [] } });
    expect(await book("second", ["Cat Two", "Dan Two"])).toMatchObject({ ok: false });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(2);
    expect(await book("third", ["Eve Three"])).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [] } });
    // Online share used up: the next family is waitlisted together.
    expect(await book("fourth", ["Fay Four", "Gus Four"])).toMatchObject({ ok: true, data: { kind: "created", waitlisted: [event.title] } });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.WAITLISTED } })).toBe(2);
    // The two held places still take walk-ins.
    const walkers = await Promise.all([1, 2].map((index) => makePass(family.id, `Family walker ${index}`)));
    for (const walker of walkers) expect(await admitWalkInForUser(ownerId, desk(event.id, walker.scanCode))).toMatchObject({ ok: true, data: { walkIn: "added" } });
  });

  it("lets walk-ins use places online registration left empty, and refuses online registration for walk-in-only events", async () => {
    const both = await makeEvent("both-free", { capacity: 3, entryMode: EventEntryMode.BOTH, walkInPlaces: 1 });
    const walkers = await Promise.all([1, 2, 3].map((index) => makePass(groupId, `Early ${index}`)));
    for (const walker of walkers) expect(await admitWalkInForUser(ownerId, desk(both.id, walker.scanCode))).toMatchObject({ ok: true });
    expect(await confirmedCount(both.id)).toBe(3);

    const walkOnly = await makeEvent("walk-only", { entryMode: EventEntryMode.WALK_IN });
    await prisma.eventGroup.update({ where: { id: groupId }, data: { isPublished: true } });
    const refused = await bookGroupPasses(
      { orgSlug, groupSlug: `open-${suffix}`, contactName: "No Need", contactEmail: `noneed-${suffix}@example.test`, people: [{ name: "No Need", eventIds: [walkOnly.id] }] },
      { userId: null },
    );
    expect(refused).toMatchObject({ ok: false });
    const group = await loadPublicGroup(orgSlug, `open-${suffix}`);
    expect(group?.events.find((row) => row.id === walkOnly.id)).toMatchObject({ noRegistration: true, placesLeft: null });
  });
});

describe("the PIN door station", () => {
  async function stationCall(event: { id: string; slug: string; checkInStationSecretVersion: number }, body: Record<string, unknown>) {
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    const response = await stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }) }));
    return { status: response.status, body: await response.json() };
  }

  it("adds walk-ins only when allowed, and overrides capacity only with its own setting", async () => {
    const event = await makeEvent("station", { capacity: 1, pin: true });
    const pass = await makePass(groupId, "Lu Station");
    expect(await stationCall(event, { action: "admitWalkIn", rawInput: pass.scanCode })).toMatchObject({ status: 409, body: { code: "NOT_REGISTERED" } });

    await prisma.event.update({ where: { id: event.id }, data: { stationCanAdmitWalkIns: true } });
    const preview = await stationCall(event, { action: "previewWalkIn", rawInput: pass.scanCode });
    expect(preview.body).toMatchObject({ ok: true, data: { name: "Lu Station", canOverride: false, full: false } });
    const added = await stationCall(event, { action: "admitWalkIn", rawInput: pass.scanCode });
    expect(added.body).toMatchObject({ ok: true, data: { walkIn: "added", alreadyCheckedIn: false, placesTaken: 1, capacity: 1 } });

    const late = await makePass(groupId, "Mo Station");
    const full = await stationCall(event, { action: "admitWalkIn", rawInput: late.scanCode, overrideCapacity: true });
    expect(full).toMatchObject({ status: 409, body: { code: "CAPACITY_FULL", placesTaken: 1, capacity: 1 } });

    await prisma.event.update({ where: { id: event.id }, data: { stationCanOverrideCapacity: true } });
    const overridden = await stationCall(event, { action: "admitWalkIn", rawInput: late.scanCode, overrideCapacity: true });
    expect(overridden.body).toMatchObject({ ok: true, data: { walkIn: "added", placesTaken: 2 } });
    expect(await prisma.auditEvent.findFirst({ where: { organisationId, action: "EVENT_WALK_IN_CAPACITY_OVERRIDE", targetId: overridden.body.data.rsvpId } })).toMatchObject({ actorUserId: null });

    const undo = await stationCall(event, { action: "undo", rsvpId: overridden.body.data.rsvpId });
    expect(undo.body).toEqual({ ok: true, data: { walkInRemoved: true } });
    expect(await confirmedCount(event.id)).toBe(1);
    stationCookie.value = "";
  });
});

describe("offline roster and settings", () => {
  it("marks walk-in events on the offline roster", async () => {
    const event = await makeEvent("offline");
    const roster = await downloadOfflineCheckInRosterForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id });
    expect(roster.ok && roster.data).toMatchObject({ isGrouped: true, walkIns: true });
    const plain = await makeEvent("offline-plain", { entryMode: EventEntryMode.REGISTRATION_ONLY });
    const plainRoster = await downloadOfflineCheckInRosterForUser(ownerId, { organisationSlug: orgSlug, eventId: plain.id });
    expect(plainRoster.ok && plainRoster.data).toMatchObject({ walkIns: false });
  });

  it("saves the entry mode and station switches for organisation owners and admins only", async () => {
    const event = await makeEvent("settings", { entryMode: EventEntryMode.REGISTRATION_ONLY, capacity: 10 });
    const input = { organisationSlug: orgSlug, eventId: event.id };
    expect(await setEntryModeForUser(ownerId, { ...input, entryMode: "BOTH", walkInPlaces: 10 })).toMatchObject({ ok: false });
    expect(await setEntryModeForUser(ownerId, { ...input, entryMode: "BOTH", walkInPlaces: 3 })).toMatchObject({ ok: true, data: { entryMode: "BOTH", walkInPlaces: 3 } });
    expect(await setEntryModeForUser(ownerId, { ...input, entryMode: "WALK_IN", walkInPlaces: 3 })).toMatchObject({ ok: true, data: { entryMode: "WALK_IN", walkInPlaces: null } });
    expect(await prisma.auditEvent.count({ where: { organisationId, action: "EVENT_ENTRY_MODE_UPDATED", targetId: event.id } })).toBe(2);

    // A co-organiser, even with the edit grant, can change neither: the entry
    // mode and held places decide who can register and how many.
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: staffId, permissions: ["CHECK_IN", "EDIT_DETAILS"] } });
    expect(await setEntryModeForUser(staffId, { ...input, entryMode: "BOTH", walkInPlaces: 2 })).toMatchObject({ ok: false, error: "Only people who manage every event can change walk-in entry for this event." });
    expect(await prisma.event.findUniqueOrThrow({ where: { id: event.id }, select: { entryMode: true, walkInPlaces: true } })).toEqual({ entryMode: "WALK_IN", walkInPlaces: null });
    await prisma.membership.update({ where: { userId_organisationId: { userId: staffId, organisationId } }, data: { role: MembershipRole.ADMIN } });
    expect(await setEntryModeForUser(staffId, { ...input, entryMode: "WALK_IN" })).toMatchObject({ ok: true });
    await prisma.membership.update({ where: { userId_organisationId: { userId: staffId, organisationId } }, data: { role: MembershipRole.MEMBER } });
    expect(await setStationWalkInsForUser(staffId, { ...input, stationCanAdmitWalkIns: true, stationCanOverrideCapacity: true })).toMatchObject({ ok: false });
    expect(await setStationWalkInsForUser(ownerId, { ...input, stationCanAdmitWalkIns: false, stationCanOverrideCapacity: true })).toMatchObject({ ok: true, data: { stationCanAdmitWalkIns: false, stationCanOverrideCapacity: false } });

    // Outside a group, team events stay registration only (individual ones are covered in standalone-walk-ins.db.test.ts).
    const loose = await makeEvent("settings-loose", { groupId: null, entryMode: EventEntryMode.REGISTRATION_ONLY });
    await prisma.event.update({ where: { id: loose.id }, data: { registrationMode: "TEAM", teamMaxSize: 4 } });
    expect(await setEntryModeForUser(ownerId, { organisationSlug: orgSlug, eventId: loose.id, entryMode: "WALK_IN" })).toMatchObject({ ok: false });
  });

  it("does not let a group publish on walk-in-only events alone", async () => {
    const group = await prisma.eventGroup.create({ data: { organisationId, title: "Drop-in", slug: `dropin-${suffix}`, startDateTime: new Date(), endDateTime: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000), timezone: "UTC" } });
    await makeEvent("dropin", { groupId: group.id, entryMode: EventEntryMode.WALK_IN });
    const result = await setEventGroupPublished({ organisationId, actorUserId: ownerId }, group.id, true);
    expect(result.ok).toBe(false);
  });
});
