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
import { generateScanCode, generateViewToken } from "@/lib/passTokens";
import { fastScanForUser, undoCheckInForUser } from "@/lib/core/checkin";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";

/*
 * Fast scan mode (docs/EVENT_GROUPS.md, "Fast scan mode"): one call per scan,
 * no confirm step, at the desk and the PIN station. It never uses the
 * waitlist or capacity overrides.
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
      title: `Fast ${label}`,
      slug: `fast-${label}-${suffix}`,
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
    data: { eventGroupId: group, contactName: name, contactEmail: `fast-${sequence}-${suffix}@example.test`, manageTokenHash: `fast-hash-${sequence}-${suffix}` },
  });
  return prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group, name, scanCode: generateScanCode(), viewToken: generateViewToken() } });
}



beforeAll(async () => {
  orgSlug = `fast-${suffix}`;
  const owner = await prisma.user.create({ data: { email: `fast-owner-${suffix}@example.test`, name: "Fast Owner", emailVerified: new Date() } });
  ownerId = owner.id;
  const staff = await prisma.user.create({ data: { email: `fast-staff-${suffix}@example.test`, name: "Fast Staff", emailVerified: new Date() } });
  staffId = staff.id;
  const org = await prisma.organisation.create({
    data: { name: `Fast ${suffix}`, slug: orgSlug, memberships: { create: [{ userId: ownerId, role: MembershipRole.OWNER }, { userId: staffId, role: MembershipRole.MEMBER }] } },
  });
  organisationId = org.id;
  const other = await prisma.organisation.create({ data: { name: `Fast other ${suffix}`, slug: `fast-other-${suffix}` } });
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

const scan = (eventId: string, rawInput: string, as = ownerId) => fastScanForUser(as, { organisationSlug: orgSlug, eventId, rawInput });

describe("fast scan at the desk", () => {
  it("checks a ticket in without a confirm step, then answers already checked in", async () => {
    const event = await makeEvent("ticket", { groupId: null, entryMode: EventEntryMode.REGISTRATION_ONLY });
    const rsvp = await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:t-${suffix}@example.test`, guestEmail: `t-${suffix}@example.test`, guestName: "Tia Ticket" } });
    expect(await scan(event.id, rsvp.checkInToken)).toMatchObject({ ok: true, data: { rsvpId: rsvp.id, alreadyCheckedIn: false, walkIn: null } });
    expect(await scan(event.id, rsvp.checkInToken)).toMatchObject({ ok: true, data: { alreadyCheckedIn: true } });
    expect(await prisma.checkInEvent.count({ where: { rsvpId: rsvp.id, action: "CHECKED_IN" } })).toBe(1);
  });

  it("adds walk-ins until full, then answers Full without overriding", async () => {
    const event = await makeEvent("walk", { capacity: 2 });
    const passes = await Promise.all([1, 2, 3].map((index) => makePass(groupId, `Fast walker ${index}`)));
    expect(await scan(event.id, passes[0]!.scanCode)).toMatchObject({ ok: true, data: { walkIn: "added", placesTaken: 1, capacity: 2 } });
    expect(await scan(event.id, passes[1]!.scanCode)).toMatchObject({ ok: true, data: { walkIn: "added", placesTaken: 2 } });
    expect(await scan(event.id, passes[2]!.scanCode)).toEqual({ ok: false, error: "Full: 2 of 2 places taken.", code: "CAPACITY_FULL" });
    expect(await scan(event.id, passes[0]!.scanCode)).toMatchObject({ ok: true, data: { alreadyCheckedIn: true, walkIn: null } });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(2);
    expect(await prisma.auditEvent.count({ where: { organisationId, action: "EVENT_WALK_IN_CAPACITY_OVERRIDE" } })).toBe(0);
  });

  it("answers Not registered at a registration-only event and never uses the waitlist override", async () => {
    const event = await makeEvent("regonly", { entryMode: EventEntryMode.REGISTRATION_ONLY });
    const stranger = await makePass(groupId, "Uma Unregistered");
    expect(await scan(event.id, stranger.scanCode)).toMatchObject({ ok: false, code: "NOT_REGISTERED" });
    const waiting = await makePass(groupId, "Vic Waiting");
    await prisma.rSVP.create({ data: { eventId: event.id, passId: waiting.id, attendeeKey: `pass:${waiting.id}`, guestName: waiting.name, guestEmail: `v-${waiting.id}@example.test`, status: RsvpStatus.WAITLISTED } });
    const refused = await scan(event.id, waiting.scanCode);
    expect(refused.ok).toBe(false);
    expect(await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, passId: waiting.id } })).toMatchObject({ status: RsvpStatus.WAITLISTED, checkedInAt: null });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, passId: stranger.id } })).toBe(0);
  });

  it("refuses another organisation's pass and another organisation's member", async () => {
    const event = await makeEvent("isolation");
    const foreign = await makePass(otherGroupId, "Wes Foreign");
    expect(await scan(event.id, foreign.scanCode)).toEqual({ ok: false, error: "No matching ticket found." });
    const outsider = await prisma.user.create({ data: { email: `fast-outsider-${suffix}@example.test` } });
    await prisma.membership.create({ data: { userId: outsider.id, organisationId: otherOrganisationId, role: MembershipRole.OWNER } });
    const pass = await makePass(groupId, "Xia Local");
    expect((await scan(event.id, pass.scanCode, outsider.id)).ok).toBe(false);
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
    await prisma.user.delete({ where: { id: outsider.id } });
  });

  it("carries the main-entry note for a walk-in at an activity", async () => {
    const span = { startDateTime: new Date(Date.now() - 24 * 60 * 60 * 1000), endDateTime: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000), timezone: "UTC" };
    const day = await prisma.eventGroup.create({ data: { organisationId, title: "Note day", slug: `note-${suffix}`, ...span } });
    const main = await makeEvent("note-main", { groupId: day.id, entryMode: EventEntryMode.REGISTRATION_ONLY });
    await prisma.event.update({ where: { id: main.id }, data: { groupRole: EventGroupRole.MAIN_ENTRY, startDateTime: new Date(Date.now() - 60 * 60 * 1000) } });
    const activity = await makeEvent("note-activity", { groupId: day.id });
    const pass = await makePass(day.id, "Noa Note");
    expect(await scan(activity.id, pass.scanCode)).toMatchObject({ ok: true, data: { walkIn: "added", notAtMainEntryToday: true } });
  });

  it("undoing the last fast-scanned walk-in frees the place", async () => {
    const event = await makeEvent("undo", { capacity: 1 });
    const first = await makePass(groupId, "Yan First");
    const second = await makePass(groupId, "Zed Second");
    const added = await scan(event.id, first.scanCode);
    expect(await scan(event.id, second.scanCode)).toMatchObject({ code: "CAPACITY_FULL" });
    expect(await undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: added.ok ? added.data!.rsvpId : "" })).toEqual({ ok: true, data: { walkInRemoved: true } });
    expect(await scan(event.id, second.scanCode)).toMatchObject({ ok: true, data: { walkIn: "added" } });
  });
});

describe("fast scan at the PIN station", () => {
  async function stationCall(event: { id: string; slug: string; checkInStationSecretVersion: number }, body: Record<string, unknown>) {
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    const response = await stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }) }));
    return { status: response.status, body: await response.json() };
  }

  it("checks in registered passes, adds walk-ins only when allowed, and never overrides", async () => {
    const event = await makeEvent("station", { capacity: 2, pin: true });
    const registered = await makePass(groupId, "Ari Registered");
    await prisma.rSVP.create({ data: { eventId: event.id, passId: registered.id, attendeeKey: `pass:${registered.id}`, guestName: registered.name, guestEmail: `r-${registered.id}@example.test` } });
    expect((await stationCall(event, { action: "fastScan", rawInput: registered.scanCode })).body).toMatchObject({ ok: true, data: { displayName: "Ari Registered", alreadyCheckedIn: false } });
    expect((await stationCall(event, { action: "fastScan", rawInput: registered.scanCode })).body).toMatchObject({ ok: true, data: { alreadyCheckedIn: true } });

    const walker = await makePass(groupId, "Bea Walker");
    expect(await stationCall(event, { action: "fastScan", rawInput: walker.scanCode })).toMatchObject({ status: 409, body: { code: "NOT_REGISTERED" } });
    await prisma.event.update({ where: { id: event.id }, data: { stationCanAdmitWalkIns: true, stationCanOverrideCapacity: true } });
    expect((await stationCall(event, { action: "fastScan", rawInput: walker.scanCode })).body).toMatchObject({ ok: true, data: { walkIn: "added", placesTaken: 2 } });
    const late = await makePass(groupId, "Cal Late");
    // Fast scan never overrides capacity, even when the station may.
    expect(await stationCall(event, { action: "fastScan", rawInput: late.scanCode, overrideCapacity: true })).toMatchObject({ status: 409, body: { code: "CAPACITY_FULL" } });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(2);
    stationCookie.value = "";
  });
});
