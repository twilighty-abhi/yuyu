import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }) }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  getClientIpFromHeaders: () => "203.0.113.7",
}));

import { prisma } from "@/lib/db";
import { generateScanCode, generateViewToken } from "@/lib/passTokens";
import { checkInByTokenForUser, downloadOfflineCheckInRosterForUser, previewCheckInByTokenForUser } from "@/lib/core/checkin";
import { checkInToListForUser, createCheckInListForUser } from "@/lib/core/checkinLists";
import { badgeQrValue, resolvePassScanCode } from "@/lib/core/passScan";
import { PUBLISH_NEEDS_OPEN_EVENT, setEventGroupPublished } from "@/lib/core/eventGroups";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";

/*
 * Event-group pass scanning (docs/EVENT_GROUPS.md, "Scanning"): one pass QR
 * checks the same person in at each event of its group separately, through
 * the desk, the PIN station, check-in lists and the offline roster.
 */

const suffix = randomUUID().replaceAll("-", "");
let organisationId = "";
let otherOrganisationId = "";
let orgSlug = "";
let ownerId = "";
let groupId = "";
let otherGroupId = "";
let sequence = 0;
const events: { main: string; workshop: string; talk: string; outside: string; otherGroupEvent: string } = { main: "", workshop: "", talk: "", outside: "", otherGroupEvent: "" };

async function makeEvent(label: string, options: { organisationId?: string; groupId?: string | null; role?: EventGroupRole; start?: Date; pin?: boolean } = {}) {
  const start = options.start ?? new Date("2035-03-01T09:00:00.000Z");
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? organisationId,
      title: `Scan ${label}`,
      slug: `scan-${label}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 8 * 60 * 60 * 1000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: 50,
      eventGroupId: options.groupId ?? null,
      groupRole: options.groupId ? (options.role ?? EventGroupRole.ACTIVITY) : null,
      checkInStationPinHash: options.pin ? "$2a$12$placeholderplaceholderplaceholderplaceholderpla" : null,
      page: { create: { isPublished: true } },
    },
  });
  return event.id;
}

async function makePass(group: string, name: string) {
  sequence += 1;
  const booking = await prisma.passBooking.create({
    data: { eventGroupId: group, contactName: name, contactEmail: `pass-${sequence}-${suffix}@example.test`, manageTokenHash: `hash-${sequence}-${suffix}` },
  });
  return prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group, name, scanCode: generateScanCode(), viewToken: generateViewToken() } });
}

async function register(eventId: string, pass: { id: string; name: string }, status: RsvpStatus = RsvpStatus.CONFIRMED) {
  return prisma.rSVP.create({ data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: pass.name, guestEmail: `p-${pass.id}@example.test`, status } });
}

const desk = (eventId: string, rawInput: string) => ({ organisationSlug: orgSlug, eventId, rawInput });

beforeAll(async () => {
  orgSlug = `scan-${suffix}`;
  const owner = await prisma.user.create({ data: { email: `scan-owner-${suffix}@example.test`, name: "Scan Owner", emailVerified: new Date() } });
  ownerId = owner.id;
  const org = await prisma.organisation.create({ data: { name: `Scan ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } });
  organisationId = org.id;
  const other = await prisma.organisation.create({ data: { name: `Scan other ${suffix}`, slug: `scan-other-${suffix}` } });
  otherOrganisationId = other.id;
  const group = await prisma.eventGroup.create({
    data: { organisationId, title: "Science weekend", slug: `weekend-${suffix}`, startDateTime: new Date("2035-03-01T00:00:00Z"), endDateTime: new Date("2035-03-03T00:00:00Z"), timezone: "UTC" },
  });
  groupId = group.id;
  const otherGroup = await prisma.eventGroup.create({
    data: { organisationId: otherOrganisationId, title: "Other fest", slug: `fest-${suffix}`, startDateTime: new Date("2035-03-01T00:00:00Z"), endDateTime: new Date("2035-03-03T00:00:00Z"), timezone: "UTC" },
  });
  otherGroupId = otherGroup.id;
  events.main = await makeEvent("main", { groupId, role: EventGroupRole.MAIN_ENTRY });
  events.workshop = await makeEvent("workshop", { groupId });
  events.talk = await makeEvent("talk", { groupId });
  events.outside = await makeEvent("outside");
  events.otherGroupEvent = await makeEvent("other-group", { organisationId: otherOrganisationId, groupId: otherGroupId });
  identity.id = ownerId;
});

afterAll(async () => {
  for (const id of [organisationId, otherOrganisationId]) {
    if (!id) continue;
    await prisma.rSVP.deleteMany({ where: { event: { organisationId: id } } });
    await prisma.organisation.deleteMany({ where: { id } });
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
  await prisma.$disconnect();
});

describe("pass scanning at the desk", () => {
  it("checks one person in at three events with three separate records", async () => {
    const pass = await makePass(groupId, "Ada Visitor");
    const rsvps = await Promise.all([events.main, events.workshop, events.talk].map((eventId) => register(eventId, pass)));

    const first = await checkInByTokenForUser(ownerId, desk(events.main, pass.scanCode));
    expect(first.ok && first.data).toMatchObject({ rsvpId: rsvps[0]!.id, alreadyCheckedIn: false, checkInQrToken: pass.scanCode });
    // Checking in at one event changes nothing on the others.
    const after = await prisma.rSVP.findMany({ where: { passId: pass.id }, select: { eventId: true, checkedInAt: true } });
    expect(after.filter((row) => row.checkedInAt).map((row) => row.eventId)).toEqual([events.main]);

    for (const eventId of [events.workshop, events.talk]) {
      const result = await checkInByTokenForUser(ownerId, desk(eventId, pass.scanCode));
      expect(result.ok && result.data?.alreadyCheckedIn).toBe(false);
    }
    const records = await prisma.checkInEvent.findMany({ where: { rsvpId: { in: rsvps.map((row) => row.id) }, action: "CHECKED_IN" }, select: { rsvpId: true } });
    expect(new Set(records.map((row) => row.rsvpId)).size).toBe(3);

    const second = await checkInByTokenForUser(ownerId, desk(events.main, pass.scanCode));
    expect(second.ok && second.data?.alreadyCheckedIn).toBe(true);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: rsvps[0]!.id, action: "CHECKED_IN" } })).toBe(1);
  });

  it("previews a pass the same way, also from a pasted pass URL", async () => {
    const pass = await makePass(groupId, "Bo Preview");
    const rsvp = await register(events.workshop, pass);
    const preview = await previewCheckInByTokenForUser(ownerId, desk(events.workshop, `https://events.example.test/x/${pass.scanCode}`));
    expect(preview.ok && preview.data).toMatchObject({ rsvpId: rsvp.id, alreadyCheckedIn: false, gate: { ok: true } });
  });

  it("answers NOT_REGISTERED for a pass of this group without a registration here", async () => {
    const pass = await makePass(groupId, "Cy Unregistered");
    await register(events.main, pass);
    const result = await checkInByTokenForUser(ownerId, desk(events.talk, pass.scanCode));
    expect(result).toEqual({ ok: false, error: "Not registered for this event.", code: "NOT_REGISTERED" });
    expect(await prisma.rSVP.count({ where: { passId: pass.id } })).toBe(1);
  });

  it("gives passes from another group or organisation the unknown-ticket answer", async () => {
    const foreign = await makePass(otherGroupId, "Di Foreign");
    await register(events.otherGroupEvent, foreign);
    const unknown = await checkInByTokenForUser(ownerId, desk(events.main, generateScanCode()));
    const fromOtherOrg = await checkInByTokenForUser(ownerId, desk(events.main, foreign.scanCode));
    expect(fromOtherOrg).toEqual(unknown);
    expect(unknown).toEqual({ ok: false, error: "No matching ticket found." });

    // An event outside any group never resolves passes, even this group's.
    const local = await makePass(groupId, "Ed Local");
    await register(events.main, local);
    expect(await checkInByTokenForUser(ownerId, desk(events.outside, local.scanCode))).toEqual(unknown);
  });

  it("keeps ordinary tickets scanning exactly as before", async () => {
    const email = `ticket-${suffix}@example.test`;
    const ticket = await prisma.rSVP.create({ data: { eventId: events.outside, attendeeKey: `guest:${email}`, guestEmail: email, guestName: "Fay Ticket", status: RsvpStatus.CONFIRMED } });
    const result = await checkInByTokenForUser(ownerId, desk(events.outside, ticket.checkInToken));
    expect(result.ok && result.data).toMatchObject({ rsvpId: ticket.id, checkInQrToken: ticket.checkInToken });
    // A ticket from another event keeps its own message.
    expect(await checkInByTokenForUser(ownerId, desk(events.main, ticket.checkInToken))).toEqual({ ok: false, error: "This ticket is not for this event." });
  });

  it("still applies the status gate to pass registrations", async () => {
    const pass = await makePass(groupId, "Gus Waitlist");
    await register(events.talk, pass, RsvpStatus.WAITLISTED);
    const result = await checkInByTokenForUser(ownerId, desk(events.talk, pass.scanCode));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.needsForce).toBe(true);
  });

  it("resolvePassScanCode ignores non-pass shapes", async () => {
    const event = { id: events.main, organisationId, eventGroupId: groupId };
    expect(await resolvePassScanCode(event, "not-a-pass-code")).toEqual({ kind: "unknown" });
    expect(await resolvePassScanCode({ ...event, eventGroupId: null }, generateScanCode())).toEqual({ kind: "unknown" });
    expect(badgeQrValue({ checkInToken: "ticket", pass: null })).toBe("ticket");
    expect(badgeQrValue({ checkInToken: "ticket", pass: { scanCode: "yyp_code" } })).toBe("yyp_code");
  });
});

describe("pass scanning at the PIN station", () => {
  it("previews and checks in a pass, and refuses an unregistered one", async () => {
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    const stationEvent = await makeEvent("station", { groupId, start: soon, pin: true });
    const event = await prisma.event.findUniqueOrThrow({ where: { id: stationEvent } });
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion, event.startDateTime, event.endDateTime)!;
    expect(stationCookie.value).toBeTruthy();
    const pass = await makePass(groupId, "Hal Station");
    const rsvp = await register(stationEvent, pass);
    const call = (body: Record<string, unknown>) =>
      stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }) }));

    const preview = await call({ action: "previewToken", rawInput: pass.scanCode });
    const previewBody = await preview.json();
    expect(previewBody).toMatchObject({ ok: true, data: { rsvpId: rsvp.id, checkInQrToken: pass.scanCode } });
    const checkIn = await call({ action: "checkInRsvp", rsvpId: rsvp.id });
    expect((await checkIn.json()).ok).toBe(true);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt).not.toBeNull();

    const stranger = await makePass(groupId, "Ivy Stranger");
    const refused = await call({ action: "previewToken", rawInput: stranger.scanCode });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, error: "Not registered for this event.", code: "NOT_REGISTERED" });
    const foreign = await makePass(otherGroupId, "Jo Elsewhere");
    expect(await (await call({ action: "previewToken", rawInput: foreign.scanCode })).json()).toEqual({ ok: false, error: "RSVP not found." });
    stationCookie.value = "";
  });
});

describe("pass scanning on check-in lists and offline", () => {
  it("records a list check-in for a pass registration", async () => {
    const created = await createCheckInListForUser(ownerId, { organisationSlug: orgSlug, eventId: events.workshop, name: `Lunch ${suffix}` });
    expect(created.ok).toBe(true);
    const listId = created.ok ? created.data!.id : "";
    const pass = await makePass(groupId, "Kit Lunch");
    const rsvp = await register(events.workshop, pass);
    const result = await checkInToListForUser(ownerId, { organisationSlug: orgSlug, eventId: events.workshop, listId, rawInput: pass.scanCode });
    expect(result.ok && result.data?.rsvpId).toBe(rsvp.id);
    const other = await makePass(groupId, "Lu Nolunch");
    expect(await checkInToListForUser(ownerId, { organisationSlug: orgSlug, eventId: events.workshop, listId, rawInput: other.scanCode }))
      .toMatchObject({ ok: false, code: "NOT_REGISTERED" });
  });

  it("includes pass scan codes in the offline roster", async () => {
    const pass = await makePass(groupId, "Mo Offline");
    const rsvp = await register(events.talk, pass);
    const email = `talk-ticket-${suffix}@example.test`;
    const ticket = await prisma.rSVP.create({ data: { eventId: events.outside, attendeeKey: `guest:${email}`, guestEmail: email, status: RsvpStatus.CONFIRMED } });
    const roster = await downloadOfflineCheckInRosterForUser(ownerId, { organisationSlug: orgSlug, eventId: events.talk });
    const row = roster.ok ? roster.data!.rows.find((item) => item.rsvpId === rsvp.id) : undefined;
    expect(row).toMatchObject({ passScanCode: pass.scanCode, ticketToken: rsvp.checkInToken });
    const outside = await downloadOfflineCheckInRosterForUser(ownerId, { organisationSlug: orgSlug, eventId: events.outside });
    expect(outside.ok && outside.data!.rows.find((item) => item.rsvpId === ticket.id)?.passScanCode).toBeNull();
  });
});

describe("publishing groups", () => {
  it("needs a published event with a released website, and is tenant scoped", async () => {
    const ctx = { organisationId, actorUserId: ownerId };
    const empty = await prisma.eventGroup.create({
      data: { organisationId, title: "Empty", slug: `empty-${suffix}`, startDateTime: new Date("2035-04-01T00:00:00Z"), endDateTime: new Date("2035-04-02T00:00:00Z"), timezone: "UTC" },
    });
    expect(await setEventGroupPublished(ctx, empty.id, true)).toEqual({ ok: false, error: PUBLISH_NEEDS_OPEN_EVENT });
    const draft = await makeEvent("draft", { groupId: empty.id });
    await prisma.event.update({ where: { id: draft }, data: { status: EventStatus.DRAFT } });
    await prisma.eventPage.update({ where: { eventId: draft }, data: { isPublished: false } });
    expect((await setEventGroupPublished(ctx, empty.id, true)).ok).toBe(false);

    expect(await setEventGroupPublished(ctx, groupId, true)).toEqual({ ok: true, data: { isPublished: true } });
    expect((await prisma.eventGroup.findUniqueOrThrow({ where: { id: groupId } })).isPublished).toBe(true);
    expect(await prisma.auditEvent.count({ where: { action: "EVENT_GROUP_PUBLISHED", targetId: groupId } })).toBe(1);
    expect(await setEventGroupPublished(ctx, groupId, false)).toEqual({ ok: true, data: { isPublished: false } });
    expect(await setEventGroupPublished({ organisationId: otherOrganisationId, actorUserId: ownerId }, groupId, true)).toEqual({ ok: false, error: "Event group not found." });
    expect(await setEventGroupPublished(ctx, groupId, "yes")).toEqual({ ok: false, error: "Invalid input." });
  });
});
