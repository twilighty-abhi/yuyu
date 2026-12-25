import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPermission, EventPrivacyType, EventStatus, GroupQuestionScope, MembershipRole, RegistrationFieldType, RsvpStatus, type Event, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * Task 2C (docs/EVENT_GROUPS.md, "Organiser side of bookings"): "Check in
 * all" at the desk gives each person in a booking their own check-in record
 * (per day for per-day events) and never overrides; Guests · People and the
 * attendee CSV show pass holder, contact, guardian and group answers, filter
 * by a group choice answer, and stay limited to registration managers and to
 * the organisation.
 */

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { bookGroupPasses } from "@/lib/core/groupPasses";
import { checkInBookingForUser, checkInByRsvpIdForUser, previewCheckInByRsvpIdForUser, previewCheckInByTokenForUser } from "@/lib/core/checkin";
import { listAttendeesPage } from "@/lib/eventDashboard/attendees";
import { groupAnswerParam } from "@/lib/attendeeListQuery";
import { sanitizeViewParams } from "@/lib/savedViews";
import { GET as exportAttendees } from "@/app/api/exports/events/[eventId]/attendees/route";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `bookcheck-${suffix}`;
const otherOrgSlug = `bookcheck-b-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let otherOrganisationId = "";
let adminId = "";
let memberId = "";
let checkerId = "";
let outsiderId = "";
let sequence = 0;

async function makeGroup(organisation = organisationId) {
  sequence += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId: organisation,
      title: `Tech conference ${sequence}`,
      slug: `tech-conf-${sequence}`,
      startDateTime: new Date("2035-06-01T00:00:00.000Z"),
      endDateTime: new Date("2035-06-03T00:00:00.000Z"),
      timezone: "UTC",
      isPublished: true,
      // A parent and their children (docs/EVENT_GROUPS.md, "Registering children").
      allowChildren: true,
      maxChildrenPerRegistration: 10,
      collectMinorDetails: true,
    },
  });
}

async function makeEvent(group: EventGroup, capacity: number | null = null): Promise<Event> {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId: group.organisationId,
      title: `Talk ${sequence}`,
      slug: `talk-${suffix}-${sequence}`,
      startDateTime: new Date("2035-06-02T10:00:00.000Z"),
      endDateTime: new Date("2035-06-02T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity,
      eventGroupId: group.id,
      groupRole: EventGroupRole.MAIN_ENTRY,
      page: { create: { isPublished: true } },
    },
  });
}

async function bookFamily(group: EventGroup, eventIds: string[], orgSlugFor = orgSlug, people = ["Ann Lee", "Bo Lee", "Cy Lee"]) {
  sequence += 1;
  const contactEmail = `family-${sequence}-${suffix}@example.test`;
  const result = await bookGroupPasses(
    {
      orgSlug: orgSlugFor,
      groupSlug: group.slug,
      contactName: people[0],
      contactEmail,
      bookingAnswers: {},
      guardianConsent: true,
      guardianPhone: "+44 7700 900123",
      people: people.map((name, index) => ({
        name,
        eventIds,
        answers: {},
        ...(index === 0 ? { isMinor: false } : { age: 6 + index }),
      })),
    },
    { userId: null },
  );
  if (!result.ok) throw new Error(result.error);
  return prisma.passBooking.findUniqueOrThrow({
    where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail } },
    include: { passes: { orderBy: { sortOrder: "asc" }, include: { rsvps: true } } },
  });
}

const desk = (eventId: string, rsvpId: string, extra: Record<string, unknown> = {}) => ({ organisationSlug: orgSlug, eventId, rsvpId, ...extra });

describe.sequential("booking check-in and guest list", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: `Book check ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Book check B ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = otherOrg.id;
    const users = await Promise.all(
      ["admin", "member", "checker", "outsider"].map((label) => prisma.user.create({ data: { name: label, email: `${label}-${suffix}@example.test`, emailVerified: new Date() } })),
    );
    [adminId, memberId, checkerId, outsiderId] = users.map((user) => user.id) as [string, string, string, string];
    await prisma.membership.createMany({
      data: [
        { userId: adminId, organisationId, role: MembershipRole.ADMIN },
        { userId: memberId, organisationId, role: MembershipRole.MEMBER },
        { userId: outsiderId, organisationId: otherOrganisationId, role: MembershipRole.ADMIN },
      ],
    });
  });

  afterAll(async () => {
    identity.id = "";
    await flushWebhookEmits();
    await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.organisation.delete({ where: { id: otherOrganisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [adminId, memberId, checkerId, outsiderId] } } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("shows the others in the booking at the desk and checks everyone in with their own records", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const other = await makeEvent(group);
    const booking = await bookFamily(group, [event.id, other.id]);
    const [ann, bo, cy] = booking.passes.map((pass) => pass.rsvps.find((rsvp) => rsvp.eventId === event.id)!);

    const preview = await previewCheckInByRsvpIdForUser(adminId, desk(event.id, bo!.id));
    expect(preview.ok).toBe(true);
    expect(preview.ok && preview.data!.bookingCompanions).toEqual([
      { rsvpId: ann!.id, displayName: "Ann Lee", status: RsvpStatus.CONFIRMED, alreadyCheckedIn: false },
      { rsvpId: cy!.id, displayName: "Cy Lee", status: RsvpStatus.CONFIRMED, alreadyCheckedIn: false },
    ]);
    // The pass QR at the desk shows the same companions.
    const scan = await previewCheckInByTokenForUser(adminId, { organisationSlug: orgSlug, eventId: event.id, rawInput: booking.passes[0]!.scanCode });
    expect(scan.ok && scan.data!.bookingCompanions?.map((person) => person.displayName)).toEqual(["Bo Lee", "Cy Lee"]);

    // One person first, by hand.
    expect((await checkInByRsvpIdForUser(adminId, desk(event.id, ann!.id))).ok).toBe(true);
    const all = await checkInBookingForUser(adminId, desk(event.id, bo!.id));
    expect(all.ok).toBe(true);
    if (!all.ok) throw new Error(all.error);
    expect(all.data!.people.map((person) => [person.displayName, person.outcome])).toEqual([["Bo Lee", "checked-in"], ["Ann Lee", "already"], ["Cy Lee", "checked-in"]]);
    expect(all.data!.scanned).toMatchObject({ rsvpId: bo!.id, alreadyCheckedIn: false });
    for (const rsvp of [ann!, bo!, cy!]) {
      expect(await prisma.checkInEvent.count({ where: { rsvpId: rsvp.id } })).toBe(1);
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt).not.toBeNull();
    }
    // Their other event is untouched.
    expect(await prisma.rSVP.count({ where: { eventId: other.id, checkedInAt: { not: null } } })).toBe(0);
    // Again: everyone already in, nothing new recorded.
    const again = await checkInBookingForUser(adminId, desk(event.id, cy!.id));
    expect(again.ok && again.data!.people.every((person) => person.outcome === "already")).toBe(true);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: { in: [ann!.id, bo!.id, cy!.id] } } })).toBe(3);
  });

  it("never overrides: waitlisted people are skipped and listed", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, 4);
    await bookFamily(group, [event.id], orgSlug, ["Early One", "Early Two"]);
    // Full: the family waits together.
    await bookFamily(group, [event.id], orgSlug, ["Mid One", "Mid Two"]);
    const waiting = await bookFamily(group, [event.id], orgSlug, ["Dee Wu", "Eli Wu", "Fay Wu"]);
    const rsvps = waiting.passes.map((pass) => pass.rsvps[0]!);
    expect(rsvps.every((rsvp) => rsvp.status === RsvpStatus.WAITLISTED)).toBe(true);
    await prisma.rSVP.update({ where: { id: rsvps[0]!.id }, data: { status: RsvpStatus.CONFIRMED } });
    const result = await checkInBookingForUser(adminId, desk(event.id, rsvps[0]!.id));
    expect(result.ok && result.data!.people.map((person) => person.outcome)).toEqual(["checked-in", "skipped", "skipped"]);
    expect(await prisma.rSVP.count({ where: { id: { in: rsvps.map((rsvp) => rsvp.id) }, checkedInAt: { not: null } } })).toBe(1);
  });

  it("checks a booking in per day on per-day events", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const booking = await bookFamily(group, [event.id], orgSlug, ["Gus Day", "Hal Day"]);
    const now = Date.now();
    await prisma.event.update({ where: { id: event.id }, data: { startDateTime: new Date(now - 26 * 3_600_000), endDateTime: new Date(now + 26 * 3_600_000), dailyCheckIn: true } });
    const rsvps = booking.passes.map((pass) => pass.rsvps[0]!);
    const result = await checkInBookingForUser(adminId, desk(event.id, rsvps[0]!.id));
    expect(result.ok && result.data!.people.map((person) => person.outcome)).toEqual(["checked-in", "checked-in"]);
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: { in: rsvps.map((rsvp) => rsvp.id) } } })).toBe(2);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: { in: rsvps.map((rsvp) => rsvp.id) }, day: { not: null } } })).toBe(2);
  });

  it("refuses ordinary registrations, other events, people without check-in access and other organisations", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const other = await makeEvent(group);
    const booking = await bookFamily(group, [event.id]);
    const rsvp = booking.passes[0]!.rsvps[0]!;
    const plainEvent = await prisma.event.create({
      data: { organisationId, title: "Plain", slug: `plain-${suffix}`, startDateTime: new Date("2035-06-02T10:00:00Z"), endDateTime: new Date("2035-06-02T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC },
    });
    const plain = await prisma.rSVP.create({ data: { eventId: plainEvent.id, guestEmail: `plain-${suffix}@example.test`, guestName: "Plain Guest", attendeeKey: `guest:plain-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });

    expect(await checkInBookingForUser(adminId, desk(plainEvent.id, plain.id))).toMatchObject({ ok: false, error: "This registration isn't part of a group booking." });
    expect(await checkInBookingForUser(adminId, desk(other.id, rsvp.id))).toMatchObject({ ok: false, error: "RSVP not found." });
    expect(await checkInBookingForUser(memberId, desk(event.id, rsvp.id))).toMatchObject({ ok: false });
    expect(await checkInBookingForUser(outsiderId, desk(event.id, rsvp.id))).toMatchObject({ ok: false });
    expect(await checkInBookingForUser(outsiderId, { ...desk(event.id, rsvp.id), organisationSlug: otherOrgSlug })).toMatchObject({ ok: false });
    expect(await checkInBookingForUser(null, desk(event.id, rsvp.id))).toMatchObject({ ok: false });
    // A check-in-only collaborator may use it.
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: checkerId, permissions: [EventPermission.CHECK_IN] } });
    expect((await checkInBookingForUser(checkerId, desk(event.id, rsvp.id))).ok).toBe(true);
    expect(await prisma.rSVP.count({ where: { eventId: event.id, checkedInAt: { not: null } } })).toBe(3);
  });

  it("shows pass, contact, guardian and group answers in Guests · People and filters by a choice answer", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group);
    const track = await prisma.eventGroupField.create({ data: { groupId: group.id, key: "track", label: "Track", type: RegistrationFieldType.SELECT, options: ["Web", "Data"], askPer: GroupQuestionScope.PERSON, settings: { askChildren: true } } });
    const city = await prisma.eventGroupField.create({ data: { groupId: group.id, key: "city", label: "City", type: RegistrationFieldType.TEXT, askPer: GroupQuestionScope.BOOKING, sortOrder: 1 } });
    sequence += 1;
    const contactEmail = `answers-${sequence}-${suffix}@example.test`;
    const booked = await bookGroupPasses(
      {
        orgSlug,
        groupSlug: group.slug,
        contactName: "Ivy Tan",
        contactEmail,
        bookingAnswers: { city: "Springfield" },
        guardianConsent: true,
        guardianPhone: "+44 7700 900123",
        people: [
          { name: "Ivy Tan", eventIds: [event.id], answers: { track: "Web" }, isMinor: false },
          { name: "Jo Tan", eventIds: [event.id], answers: { track: "Data" }, age: 11 },
        ],
      },
      { userId: null },
    );
    expect(booked.ok).toBe(true);
    const scope = { kind: "event" as const, eventId: event.id, organisationId };
    const page = await listAttendeesPage(scope, {}, { origin: "https://events.example.test", teamMode: false });
    const jo = page.rows.find((row) => row.guestName === "Jo Tan")!;
    expect(jo.pass).toEqual({ contactName: "Ivy Tan", isContact: false, isMinor: true });
    expect(jo.answers).toEqual([
      { label: "Booked by", value: `Ivy Tan (${contactEmail})` },
      { label: "Minor", value: "Yes" },
      { label: "Age", value: "11" },
      { label: "Parent or guardian", value: "Ivy Tan" },
      { label: "Guardian phone", value: "+447700900123" },
      { label: "Guardian consent", value: expect.stringMatching(/ UTC \(version 2026-12-1\)$/) },
      { label: "Track", value: "Data" },
      { label: "City", value: "Springfield" },
    ]);
    expect(page.rows.find((row) => row.guestName === "Ivy Tan")!.pass).toMatchObject({ isContact: true });

    const web = await listAttendeesPage(scope, { answer: groupAnswerParam(track.id, "Web") }, { origin: "https://events.example.test", teamMode: false });
    expect(web.rows.map((row) => row.guestName)).toEqual(["Ivy Tan"]);
    expect(web.matching).toBe(1);
    // Once-per-booking answers filter everyone in the booking (text questions too, through the same match).
    const springfield = await listAttendeesPage(scope, { answer: groupAnswerParam(city.id, "Springfield") }, { origin: "https://events.example.test", teamMode: false });
    expect(springfield.rows).toHaveLength(2);
    // Another organisation's scope sees nothing.
    const foreign = await listAttendeesPage({ ...scope, organisationId: otherOrganisationId }, { answer: groupAnswerParam(track.id, "Web") }, { origin: "https://events.example.test", teamMode: false });
    expect(foreign.rows).toHaveLength(0);
    // A malformed answer filter is an empty page, never every row.
    expect((await listAttendeesPage(scope, { answer: "no-separator" }, { origin: "https://events.example.test", teamMode: false })).rows).toHaveLength(0);
    expect(sanitizeViewParams("GUESTS_PEOPLE", { answer: groupAnswerParam(track.id, "Web") })).toEqual({ answer: `${track.id}|Web` });
    expect(sanitizeViewParams("GUESTS_PEOPLE", { answer: "bad" })).toEqual({});

    // The CSV adds the pass columns and one column per group question, for registration managers only.
    const csvFor = async (userId: string, query = "") => {
      identity.id = userId;
      const response = await exportAttendees(new Request(`https://events.example.test/api/exports/events/${event.id}/attendees${query}`), { params: Promise.resolve({ eventId: event.id }) });
      identity.id = "";
      return response;
    };
    const response = await csvFor(adminId);
    expect(response.status).toBe(200);
    const [header, ...lines] = (await response.text()).replace(/^﻿/, "").trim().split(/\r?\n/);
    // "Walk-in" comes last, after the group questions, so earlier columns keep their positions.
    // "Age" (a child's, when the group asks) is newer still, so it comes after "Walk-in".
    expect(header!.endsWith("Pass holder,Booking contact,Booking contact email,Minor,Parent or guardian,Guardian phone,Track,City,Walk-in,Age,Guardian consent,Unsubscribed from event emails")).toBe(true);
    const joLine = lines.find((line) => line.startsWith("Jo Tan"))!;
    // The phone cell is guarded against spreadsheet formulas, as every CSV cell is.
    expect(joLine).toMatch(new RegExp(`Jo Tan,Ivy Tan,${contactEmail.replace(/[.]/g, "\\.")},Yes,Ivy Tan,'\\+447700900123,Data,Springfield,No,11,\\d{4}-\\d{2}-\\d{2}T[^,]+ \\(version 2026-12-1\\),$`));
    await prisma.rSVP.updateMany({ where: { eventId: event.id, guestName: "Jo Tan" }, data: { isWalkIn: true } });
    const walkInLine = (await (await csvFor(adminId)).text()).split(/\r?\n/).find((line) => line.startsWith("Jo Tan"))!;
    expect(walkInLine).toMatch(/,Data,Springfield,Yes,11,[^,]+\(version 2026-12-1\),$/);
    await prisma.rSVP.updateMany({ where: { eventId: event.id, guestName: "Jo Tan" }, data: { isWalkIn: false } });
    const filtered = await (await csvFor(adminId, `?answer=${encodeURIComponent(groupAnswerParam(track.id, "Data"))}`)).text();
    expect(filtered).toContain("Jo Tan");
    expect(filtered).not.toContain("\nIvy Tan,");
    expect((await csvFor(memberId)).status).toBe(404);
    expect((await csvFor(outsiderId)).status).toBe(404);
    // The audit records only that an answer filter was used, never the answer.
    const audit = await prisma.auditEvent.findFirst({ where: { action: "ATTENDEE_LIST_EXPORTED", targetId: event.id }, orderBy: { createdAt: "desc" } });
    expect(audit?.metadata).toMatchObject({ filters: "answer" });
    expect(JSON.stringify(audit?.metadata)).not.toContain("Data");
  });

  it("leaves events outside a group without pass columns", async () => {
    const plain = await prisma.event.create({
      data: { organisationId, title: "Plain two", slug: `plain-two-${suffix}`, startDateTime: new Date("2035-06-02T10:00:00Z"), endDateTime: new Date("2035-06-02T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC },
    });
    identity.id = adminId;
    const response = await exportAttendees(new Request(`https://events.example.test/api/exports/events/${plain.id}/attendees`), { params: Promise.resolve({ eventId: plain.id }) });
    identity.id = "";
    expect(await response.text()).not.toContain("Pass holder");
  });
});
