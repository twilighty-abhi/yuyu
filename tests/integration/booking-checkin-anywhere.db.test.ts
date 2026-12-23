import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus, type Event, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * "Check in all" at the PIN door station and offline (docs/EVENT_GROUPS.md,
 * "Check in a whole booking"). The station shows the others in a booking only
 * for a pass it scanned, checks the booking in only from a scanned code (never
 * an RSVP id), gives each person their own record through the ordinary commit,
 * never overrides, works on today's day, and never returns emails, ticket
 * tokens or scan codes of the others. The offline roster carries an opaque
 * booking key per pass registration.
 */

const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));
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
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { bookGroupPasses } from "@/lib/core/groupPasses";
import { downloadOfflineCheckInRosterForUser } from "@/lib/core/checkin";
import { offlineBookingKey } from "@/lib/offlineBookingKey";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `bookall-${suffix}`;
const otherOrgSlug = `bookall-b-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let otherOrganisationId = "";
let adminId = "";
let sequence = 0;

async function makeGroup(organisation = organisationId) {
  sequence += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId: organisation,
      title: `Festival ${sequence}`,
      slug: `festival-${sequence}`,
      startDateTime: new Date(Date.now() - 24 * 3_600_000),
      endDateTime: new Date(Date.now() + 72 * 3_600_000),
      timezone: "UTC",
      isPublished: true,
      // A parent and their children book together (docs/EVENT_GROUPS.md, "Registering children").
      allowChildren: true,
      maxChildrenPerRegistration: 10,
    },
  });
}

async function makeEvent(group: EventGroup, options: { capacity?: number | null; daily?: boolean } = {}): Promise<Event> {
  sequence += 1;
  const now = Date.now();
  return prisma.event.create({
    data: {
      organisationId: group.organisationId,
      title: `Entry ${sequence}`,
      slug: `entry-${suffix}-${sequence}`,
      startDateTime: new Date(now + (options.daily ? -26 : 2) * 3_600_000),
      endDateTime: new Date(now + (options.daily ? 26 : 8) * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity ?? null,
      dailyCheckIn: options.daily ?? false,
      eventGroupId: group.id,
      groupRole: EventGroupRole.MAIN_ENTRY,
      checkInStationPinHash: "$2a$12$placeholderplaceholderplaceholderplaceholderpla",
      page: { create: { isPublished: true } },
    },
  });
}

async function book(group: EventGroup, eventIds: string[], people: string[], orgSlugFor = orgSlug) {
  sequence += 1;
  const contactEmail = `family-${sequence}-${suffix}@example.test`;
  const result = await bookGroupPasses(
    { orgSlug: orgSlugFor, groupSlug: group.slug, contactName: people[0]!, contactEmail, bookingAnswers: {}, guardianConsent: true, people: people.map((name) => ({ name, eventIds, answers: {}, isMinor: false })) },
    { userId: null },
  );
  if (!result.ok) throw new Error(result.error);
  const booking = await prisma.passBooking.findUniqueOrThrow({
    where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } },
    include: { passes: { orderBy: { sortOrder: "asc" }, include: { rsvps: true } } },
  });
  return { ...booking, contactEmail };
}

async function station(event: Event, body: Record<string, unknown>, slug = orgSlug) {
  stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
  const response = await stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: slug, eventSlug: event.slug, ...body }) }));
  stationCookie.value = "";
  return { status: response.status, body: await response.json() };
}

/** Every bearer or contact value of a booking that the station must not hand out for the others. */
function secretsOf(booking: Awaited<ReturnType<typeof book>>, exceptPassIndex: number) {
  return booking.passes.flatMap((pass, index) => [
    ...(index === exceptPassIndex ? [] : [pass.scanCode]),
    pass.viewToken,
    booking.id,
    ...pass.rsvps.map((rsvp) => rsvp.checkInToken),
  ]).filter(Boolean);
}

describe.sequential("Check in all at the PIN station and offline", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: `Book all ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Book all B ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = otherOrg.id;
    const admin = await prisma.user.create({ data: { name: "Admin", email: `admin-${suffix}@example.test`, emailVerified: new Date() } });
    adminId = admin.id;
    await prisma.membership.create({ data: { userId: adminId, organisationId, role: MembershipRole.ADMIN } });
  });

  afterAll(async () => {
    stationCookie.value = "";
    await flushWebhookEmits();
    await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.organisation.delete({ where: { id: otherOrganisationId } });
    await prisma.user.deleteMany({ where: { id: adminId } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("shows the others for a scanned pass and checks the whole booking in from the scanned code", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const other = await makeEvent(group);
    const booking = await book(group, [event.id, other.id], ["Ann Lee", "Bo Lee", "Cy Lee"]);
    const [ann, bo, cy] = booking.passes.map((pass) => pass.rsvps.find((rsvp) => rsvp.eventId === event.id)!);
    const boCode = booking.passes[1]!.scanCode;

    const preview = await station(event, { action: "previewToken", rawInput: boCode });
    expect(preview.body.ok).toBe(true);
    expect(preview.body.data.bookingCompanions).toEqual([
      { rsvpId: ann!.id, displayName: "Ann Lee", status: RsvpStatus.CONFIRMED, alreadyCheckedIn: false },
      { rsvpId: cy!.id, displayName: "Cy Lee", status: RsvpStatus.CONFIRMED, alreadyCheckedIn: false },
    ]);
    const previewText = JSON.stringify(preview.body);
    for (const secret of secretsOf(booking, 1)) expect(previewText).not.toContain(secret);
    expect(JSON.stringify(preview.body.data.bookingCompanions)).not.toContain("@");

    // A guest found by search (an RSVP id) gets no companions.
    const searched = await station(event, { action: "previewRsvp", rsvpId: bo!.id });
    expect(searched.body.ok).toBe(true);
    expect(searched.body.data.bookingCompanions).toBeUndefined();

    // Ann first, by hand; then Check in all from Bo's pass.
    expect((await station(event, { action: "checkInRsvp", rsvpId: ann!.id })).body.ok).toBe(true);
    const all = await station(event, { action: "checkInBooking", rawInput: boCode });
    expect(all.status).toBe(200);
    expect(all.body.data.people).toEqual([
      { rsvpId: bo!.id, displayName: "Bo Lee", outcome: "checked-in" },
      { rsvpId: ann!.id, displayName: "Ann Lee", outcome: "already" },
      { rsvpId: cy!.id, displayName: "Cy Lee", outcome: "checked-in" },
    ]);
    expect(all.body.data.scanned).toMatchObject({ rsvpId: bo!.id, alreadyCheckedIn: false, checkInQrToken: boCode });
    const allText = JSON.stringify(all.body);
    for (const secret of secretsOf(booking, 1)) expect(allText).not.toContain(secret);
    expect(JSON.stringify(all.body.data.people)).not.toContain("@");

    for (const rsvp of [ann!, bo!, cy!]) {
      expect(await prisma.checkInEvent.count({ where: { rsvpId: rsvp.id, source: "venue-station", actorUserId: null } })).toBe(1);
    }
    // Their other event is untouched; a second Check in all records nothing new.
    expect(await prisma.rSVP.count({ where: { eventId: other.id, checkedInAt: { not: null } } })).toBe(0);
    const again = await station(event, { action: "checkInBooking", rawInput: booking.passes[2]!.scanCode });
    expect(again.body.data.people.map((person: { outcome: string }) => person.outcome)).toEqual(["already", "already", "already"]);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: { in: [ann!.id, bo!.id, cy!.id] } } })).toBe(3);

    // The pass's ticket token works as the scanned code too.
    const ticketScan = await station(event, { action: "previewToken", rawInput: bo!.checkInToken });
    expect(ticketScan.body.data.bookingCompanions).toHaveLength(2);
  });

  it("skips anyone not confirmed and never overrides", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, { capacity: 2 });
    await book(group, [event.id], ["Early One", "Early Two"]);
    const waiting = await book(group, [event.id], ["Dee Wu", "Eli Wu", "Fay Wu"]);
    const rsvps = waiting.passes.map((pass) => pass.rsvps[0]!);
    expect(rsvps.every((rsvp) => rsvp.status === RsvpStatus.WAITLISTED)).toBe(true);
    await prisma.rSVP.update({ where: { id: rsvps[0]!.id }, data: { status: RsvpStatus.CONFIRMED } });
    const result = await station(event, { action: "checkInBooking", rawInput: waiting.passes[0]!.scanCode, force: true });
    expect(result.body.data.people.map((person: { outcome: string }) => person.outcome)).toEqual(["checked-in", "skipped", "skipped"]);
    expect(result.body.data.people[1].reason).toMatch(/waitlist/i);
    expect(await prisma.rSVP.count({ where: { id: { in: rsvps.map((rsvp) => rsvp.id) }, checkedInAt: { not: null } } })).toBe(1);
  });

  it("checks a booking in on today's day for per-day events, ignoring any day sent", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, { daily: true });
    const booking = await book(group, [event.id], ["Gus Day", "Hal Day"]);
    const rsvps = booking.passes.map((pass) => pass.rsvps[0]!);
    // The station takes no day from the browser.
    expect((await station(event, { action: "checkInBooking", rawInput: booking.passes[0]!.scanCode, day: "2000-01-01" })).status).toBe(400);
    const result = await station(event, { action: "checkInBooking", rawInput: booking.passes[0]!.scanCode });
    expect(result.body.data.people.map((person: { outcome: string }) => person.outcome)).toEqual(["checked-in", "checked-in"]);
    const rows = await prisma.rsvpDayCheckIn.findMany({ where: { rsvpId: { in: rsvps.map((rsvp) => rsvp.id) } } });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.day.toISOString())).size).toBe(1);
    expect(result.body.data.scanned.checkInDay).toBeTruthy();
    const preview = await station(event, { action: "previewToken", rawInput: booking.passes[1]!.scanCode });
    expect(preview.body.data.bookingCompanions).toEqual([expect.objectContaining({ displayName: "Gus Day", alreadyCheckedIn: true })]);
  });

  it("only takes a scanned code, never an RSVP id, and stays inside the event and organisation", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const sibling = await makeEvent(group);
    const booking = await book(group, [event.id], ["Ida Ng", "Jay Ng"]);
    const otherBooking = await book(group, [sibling.id], ["Kim Ox", "Lou Ox"]);
    const foreignGroup = await makeGroup(otherOrganisationId);
    const foreignEvent = await makeEvent(foreignGroup);
    const foreign = await book(foreignGroup, [foreignEvent.id], ["Max Pi", "Ned Pi"], otherOrgSlug);
    const rsvpId = booking.passes[0]!.rsvps[0]!.id;

    // An RSVP id alone is refused: the request must carry the code.
    expect((await station(event, { action: "checkInBooking", rsvpId })).status).toBe(400);
    expect((await station(event, { action: "checkInBooking", rsvpId, rawInput: "not-a-real-code" })).body.ok).toBe(false);
    // A pass of this group registered only for another event: not registered here.
    expect((await station(event, { action: "checkInBooking", rawInput: otherBooking.passes[0]!.scanCode })).body).toMatchObject({ ok: false, code: "NOT_REGISTERED" });
    // Another organisation's pass, and this station's proof used for another organisation's event.
    expect((await station(event, { action: "checkInBooking", rawInput: foreign.passes[0]!.scanCode })).body.ok).toBe(false);
    expect((await station(event, { action: "checkInBooking", rawInput: booking.passes[0]!.scanCode }, otherOrgSlug)).body.ok).toBe(false);
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    const crossed = await stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: otherOrgSlug, eventSlug: foreignEvent.slug, action: "checkInBooking", rawInput: foreign.passes[0]!.scanCode }) }));
    stationCookie.value = "";
    expect(crossed.status).toBe(401);
    expect(await prisma.rSVP.count({ where: { eventId: { in: [event.id, sibling.id, foreignEvent.id] }, checkedInAt: { not: null } } })).toBe(0);

    // An ordinary ticket is not a booking.
    const plain = await prisma.rSVP.create({ data: { eventId: event.id, guestEmail: `plain-${suffix}@example.test`, guestName: "Plain Guest", attendeeKey: `guest:plain-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });
    expect(await station(event, { action: "checkInBooking", rawInput: plain.checkInToken })).toMatchObject({ status: 409, body: { ok: false } });
    expect((await station(event, { action: "previewToken", rawInput: plain.checkInToken })).body.data.bookingCompanions).toBeUndefined();
  });

  it("gives pass registrations an opaque booking key in the offline roster", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const second = await makeEvent(group);
    const booking = await book(group, [event.id, second.id], ["Oz Rae", "Pat Rae"]);
    const lone = await book(group, [event.id], ["Quin Solo"]);
    const plain = await prisma.rSVP.create({ data: { eventId: event.id, guestEmail: `plain-r-${suffix}@example.test`, guestName: "Plain", attendeeKey: `guest:plain-r-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });

    const roster = await downloadOfflineCheckInRosterForUser(adminId, { organisationSlug: orgSlug, eventId: event.id });
    if (!roster.ok) throw new Error(roster.error);
    const byId = new Map(roster.data!.rows.map((row) => [row.rsvpId, row]));
    const [oz, pat] = booking.passes.map((pass) => byId.get(pass.rsvps.find((rsvp) => rsvp.eventId === event.id)!.id)!);
    expect(oz!.bookingKey).toBeTruthy();
    expect(oz!.bookingKey).toBe(pat!.bookingKey);
    expect(oz!.bookingKey).toBe(offlineBookingKey(event.id, booking.id));
    expect(oz!.bookingKey).not.toContain(booking.id);
    expect(byId.get(lone.passes[0]!.rsvps[0]!.id)!.bookingKey).not.toBe(oz!.bookingKey);
    expect(byId.get(plain.id)!.bookingKey).toBeUndefined();
    // Another event's roster uses another key for the same booking.
    const secondRoster = await downloadOfflineCheckInRosterForUser(adminId, { organisationSlug: orgSlug, eventId: second.id });
    const secondKey = secondRoster.ok ? secondRoster.data!.rows.find((row) => row.displayName === "Oz Rae")?.bookingKey : undefined;
    expect(secondKey).toBeTruthy();
    expect(secondKey).not.toBe(oz!.bookingKey);
  });
});
