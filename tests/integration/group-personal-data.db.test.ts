import { randomBytes, randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, RsvpStatus, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Removing personal details after an event group has ended (task 3C,
 * docs/EVENT_GROUPS.md#removing-personal-details): who may run it, tenant
 * isolation, the refusal before the end, what is removed and what is kept,
 * idempotence, the audit entry and the personal data export.
 */

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
const reauth = vi.hoisted(() => ({ recent: true }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => reauth.recent }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { removeGroupPersonalDataAction } from "@/app/actions/event-groups";
import { GROUP_NOT_ENDED, getGroupPersonalDataStatus, removeGroupPersonalData } from "@/lib/core/groupPersonalData";
import { buildAccountDataExport, loadAccountExportSource } from "@/lib/accountDataExport";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `privacy-${suffix}`;
const otherOrgSlug = `privacy-other-${suffix}`;
let organisationId = "";
let otherOrganisationId = "";
let adminId = "";
let memberId = "";
let otherAdminId = "";
let contactUserId = "";
let sequence = 0;

const GUARDIAN_NAME = "Grace Guardian";
const GUARDIAN_PHONE = "+447700900123";
const ANSWER_TEXT = "Allergic to peanuts";

const token = () => randomBytes(24).toString("base64url");

async function makeGroup(options: { organisationId?: string; end?: string } = {}) {
  sequence += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId: options.organisationId ?? organisationId,
      title: `Family science day ${sequence}`,
      slug: `family-science-${sequence}`,
      startDateTime: new Date("2020-05-01T08:00:00.000Z"),
      endDateTime: new Date(options.end ?? "2020-05-02T18:00:00.000Z"),
      timezone: "UTC",
      isPublished: true,
      collectMinorDetails: true,
      maxPeoplePerBooking: 4,
    },
  });
}

async function makeEvent(group: EventGroup, role: EventGroupRole, end = "2020-05-01T17:00:00.000Z") {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId: group.organisationId,
      title: `Session ${sequence}`,
      slug: `privacy-session-${suffix}-${sequence}`,
      startDateTime: new Date("2020-05-01T09:00:00.000Z"),
      endDateTime: new Date(end),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      eventGroupId: group.id,
      groupRole: role,
      page: { create: { isPublished: true } },
    },
  });
}

/** A booking for a parent and a child, both registered and checked in at every event. */
async function seedBooking(group: EventGroup, eventIds: string[], userId: string | null = null) {
  sequence += 1;
  const [bookingField, personField] = await Promise.all([
    prisma.eventGroupField.create({ data: { groupId: group.id, key: `phone_${sequence}`, label: "Phone", type: RegistrationFieldType.TEXT, askPer: "BOOKING" } }),
    prisma.eventGroupField.create({ data: { groupId: group.id, key: `needs_${sequence}`, label: "Access needs", type: RegistrationFieldType.TEXT, askPer: "PERSON" } }),
  ]);
  const contactEmail = `contact-${sequence}-${suffix}@example.test`;
  const booking = await prisma.passBooking.create({
    data: {
      eventGroupId: group.id,
      contactName: "Pat Parent",
      contactEmail,
      userId,
      manageTokenHash: randomBytes(32).toString("hex"),
      guardianConsentAt: new Date("2020-04-01T10:00:00.000Z"),
      consentTextVersion: "2026-12-1",
      answers: { create: [{ fieldId: bookingField.id, valueText: "+447700900999" }] },
    },
  });
  const passes = [];
  for (const [index, person] of [{ name: "Pat Parent", isMinor: false }, { name: "Kim Child", isMinor: true }].entries()) {
    const pass = await prisma.pass.create({
      data: {
        bookingId: booking.id,
        eventGroupId: group.id,
        name: person.name,
        isMinor: person.isMinor,
        guardianName: person.isMinor ? GUARDIAN_NAME : null,
        guardianPhone: person.isMinor ? GUARDIAN_PHONE : null,
        scanCode: `yyp_${token()}`,
        viewToken: token(),
        sortOrder: index,
        answers: { create: [{ bookingId: booking.id, fieldId: personField.id, valueText: ANSWER_TEXT }] },
      },
    });
    passes.push(pass);
    for (const eventId of eventIds) {
      const rsvp = await prisma.rSVP.create({
        data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail, guestName: person.name, status: RsvpStatus.CONFIRMED, checkedInAt: new Date("2020-05-01T09:30:00.000Z") },
      });
      await prisma.checkInEvent.create({ data: { rsvpId: rsvp.id, action: "CHECKED_IN", source: "online", occurredAt: new Date("2020-05-01T09:30:00.000Z") } });
    }
  }
  return { booking, passes };
}

async function snapshotAttendance(eventIds: string[]) {
  const [rsvps, checkedIn, history] = await Promise.all([
    prisma.rSVP.count({ where: { eventId: { in: eventIds } } }),
    prisma.rSVP.count({ where: { eventId: { in: eventIds }, checkedInAt: { not: null } } }),
    prisma.checkInEvent.count({ where: { rsvp: { eventId: { in: eventIds } } } }),
  ]);
  return { rsvps, checkedIn, history };
}

async function storedPersonalData(groupId: string) {
  const [passes, bookings, answers] = await Promise.all([
    prisma.pass.findMany({ where: { eventGroupId: groupId }, select: { name: true, isMinor: true, guardianName: true, guardianPhone: true }, orderBy: { sortOrder: "asc" } }),
    prisma.passBooking.findMany({ where: { eventGroupId: groupId }, select: { contactName: true, contactEmail: true, guardianConsentAt: true, consentTextVersion: true, dataRemovedAt: true } }),
    prisma.passAnswer.count({ where: { booking: { eventGroupId: groupId } } }),
  ]);
  return { passes, bookings, answers };
}

describe.sequential("removing personal details from an ended event group", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: `Privacy ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Privacy other ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = otherOrg.id;
    const users = await Promise.all(["admin", "member", "other-admin", "contact"].map((label) =>
      prisma.user.create({ data: { name: `User ${label}`, email: `${label}-${suffix}@example.test`, emailVerified: new Date() } })));
    [adminId, memberId, otherAdminId, contactUserId] = users.map((user) => user.id);
    await prisma.membership.createMany({ data: [
      { userId: adminId, organisationId, role: MembershipRole.ADMIN },
      { userId: memberId, organisationId, role: MembershipRole.MEMBER },
      { userId: otherAdminId, organisationId: otherOrganisationId, role: MembershipRole.OWNER },
    ] });
  });

  beforeEach(() => {
    identity.id = "";
  });

  afterAll(async () => {
    const ids = [organisationId, otherOrganisationId].filter(Boolean);
    await prisma.rSVP.deleteMany({ where: { event: { organisationId: { in: ids } } } });
    await prisma.event.updateMany({ where: { organisationId: { in: ids } }, data: { eventGroupId: null, groupRole: null } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: ids } } });
    await prisma.organisation.deleteMany({ where: { id: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: [adminId, memberId, otherAdminId, contactUserId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("is refused for members, signed-out callers and other organisations, changing nothing", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, EventGroupRole.MAIN_ENTRY);
    await seedBooking(group, [event.id]);
    const before = await storedPersonalData(group.id);

    await expect(removeGroupPersonalDataAction({ organisationSlug: orgSlug, groupId: group.id })).resolves.toEqual({ ok: false, error: "You must be signed in." });
    identity.id = memberId;
    await expect(removeGroupPersonalDataAction({ organisationSlug: orgSlug, groupId: group.id })).resolves.toEqual({ ok: false, error: "You do not have permission to manage event groups." });
    // An owner of another organisation: not a member here, and their own organisation can't see the group.
    identity.id = otherAdminId;
    await expect(removeGroupPersonalDataAction({ organisationSlug: orgSlug, groupId: group.id })).resolves.toEqual({ ok: false, error: "You do not have permission to manage event groups." });
    await expect(removeGroupPersonalDataAction({ organisationSlug: otherOrgSlug, groupId: group.id })).resolves.toEqual({ ok: false, error: "Event group not found." });
    await expect(removeGroupPersonalData({ organisationId: otherOrganisationId, actorUserId: otherAdminId }, group.id)).resolves.toEqual({ ok: false, error: "Event group not found." });
    expect(await getGroupPersonalDataStatus(otherOrganisationId, group.id)).toBeNull();

    expect(await storedPersonalData(group.id)).toEqual(before);
    expect(await prisma.auditEvent.count({ where: { action: "EVENT_GROUP_PERSONAL_DATA_REMOVED", targetId: group.id } })).toBe(0);
  });

  it("is refused before the group, or any of its events, has ended", async () => {
    const future = await makeGroup({ end: "2099-01-01T00:00:00.000Z" });
    const futureEvent = await makeEvent(future, EventGroupRole.MAIN_ENTRY);
    await seedBooking(future, [futureEvent.id]);
    identity.id = adminId;
    await expect(removeGroupPersonalDataAction({ organisationSlug: orgSlug, groupId: future.id })).resolves.toEqual({ ok: false, error: GROUP_NOT_ENDED });

    // The group's own dates are over, but one event runs later.
    const late = await makeGroup();
    const lateEvent = await makeEvent(late, EventGroupRole.ACTIVITY, "2099-01-01T00:00:00.000Z");
    await seedBooking(late, [lateEvent.id]);
    await expect(removeGroupPersonalDataAction({ organisationSlug: orgSlug, groupId: late.id })).resolves.toEqual({ ok: false, error: GROUP_NOT_ENDED });
    expect(await getGroupPersonalDataStatus(organisationId, late.id)).toMatchObject({ ended: false, guardianDetails: 1, consents: 1, answers: 3 });

    for (const group of [future, late]) {
      const stored = await storedPersonalData(group.id);
      expect(stored.answers).toBe(3);
      expect(stored.passes[1]).toMatchObject({ isMinor: true, guardianName: GUARDIAN_NAME, guardianPhone: GUARDIAN_PHONE });
      expect(stored.bookings[0]!.dataRemovedAt).toBeNull();
    }
  });

  it("removes guardian details, consent and answers, keeps attendance, and audits counts only", async () => {
    const group = await makeGroup();
    const day = await makeEvent(group, EventGroupRole.MAIN_ENTRY);
    const workshop = await makeEvent(group, EventGroupRole.ACTIVITY);
    await seedBooking(group, [day.id, workshop.id], contactUserId);
    await seedBooking(group, [day.id]);
    // Another ended group in the same organisation is left alone.
    const untouched = await makeGroup();
    const untouchedEvent = await makeEvent(untouched, EventGroupRole.MAIN_ENTRY);
    await seedBooking(untouched, [untouchedEvent.id]);

    const attendanceBefore = await snapshotAttendance([day.id, workshop.id]);
    expect(attendanceBefore).toEqual({ rsvps: 6, checkedIn: 6, history: 6 });
    expect(await getGroupPersonalDataStatus(organisationId, group.id)).toMatchObject({ ended: true, removedAt: null, guardianDetails: 2, consents: 2, answers: 6 });

    identity.id = adminId;
    const result = await removeGroupPersonalDataAction({ organisationSlug: orgSlug, groupId: group.id });
    expect(result).toMatchObject({ ok: true, data: { guardianDetails: 2, consents: 2, answers: 6 } });

    const stored = await storedPersonalData(group.id);
    expect(stored.answers).toBe(0);
    expect(stored.passes).toHaveLength(4);
    for (const pass of stored.passes) expect(pass).toMatchObject({ isMinor: false, guardianName: null, guardianPhone: null });
    expect(stored.passes.map((pass) => pass.name).sort()).toEqual(["Kim Child", "Kim Child", "Pat Parent", "Pat Parent"]);
    for (const booking of stored.bookings) {
      expect(booking).toMatchObject({ contactName: "Pat Parent", guardianConsentAt: null, consentTextVersion: null });
      expect(booking.dataRemovedAt).toBeInstanceOf(Date);
    }
    expect(await snapshotAttendance([day.id, workshop.id])).toEqual(attendanceBefore);
    expect((await prisma.eventGroup.findUniqueOrThrow({ where: { id: group.id } })).personalDataRemovedAt).toBeInstanceOf(Date);
    expect(await getGroupPersonalDataStatus(organisationId, group.id)).toMatchObject({ ended: true, guardianDetails: 0, consents: 0, answers: 0 });

    const other = await storedPersonalData(untouched.id);
    expect(other.answers).toBe(3);
    expect(other.passes[1]).toMatchObject({ isMinor: true, guardianName: GUARDIAN_NAME });

    const audits = await prisma.auditEvent.findMany({ where: { action: "EVENT_GROUP_PERSONAL_DATA_REMOVED", targetId: group.id } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: adminId, organisationId, targetType: "EventGroup" });
    expect(audits[0]!.metadata).toEqual({ guardianDetails: 2, consents: 2, answers: 6 });
    const auditJson = JSON.stringify(audits[0]);
    for (const value of [GUARDIAN_NAME, GUARDIAN_PHONE, ANSWER_TEXT, "Kim Child", "Pat Parent", "example.test"]) expect(auditJson).not.toContain(value);
  });

  it("is idempotent: a second run removes nothing and keeps the first removal date", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, EventGroupRole.MAIN_ENTRY);
    await seedBooking(group, [event.id]);
    const ctx = { organisationId, actorUserId: adminId };
    const first = await removeGroupPersonalData(ctx, group.id);
    expect(first).toMatchObject({ ok: true, data: { guardianDetails: 1, consents: 1, answers: 3 } });
    const firstAt = (await prisma.passBooking.findFirstOrThrow({ where: { eventGroupId: group.id } })).dataRemovedAt;

    const second = await removeGroupPersonalData(ctx, group.id, new Date(Date.now() + 60_000));
    expect(second).toEqual({ ok: true, data: { guardianDetails: 0, consents: 0, answers: 0, removedAt: first.ok ? first.data.removedAt : "" } });
    expect((await prisma.passBooking.findFirstOrThrow({ where: { eventGroupId: group.id } })).dataRemovedAt).toEqual(firstAt);
    expect(await snapshotAttendance([event.id])).toEqual({ rsvps: 2, checkedIn: 2, history: 2 });
  });

  it("shows the removal in the contact's personal data export", async () => {
    const source = await loadAccountExportSource(contactUserId);
    const exported = buildAccountDataExport(source!);
    const [booking] = exported.eventGroupBookings;
    expect(booking).toMatchObject({ guardianConsentAt: null, answers: [] });
    expect(booking!.personalDetailsRemovedAt).toEqual(expect.any(String));
    for (const person of booking!.people) {
      expect(person).toMatchObject({ isMinor: null, guardianName: null, guardianPhone: null, answers: [] });
      expect(person.events.every((event) => event.checkedInAt !== null)).toBe(true);
    }
    const json = JSON.stringify(exported);
    for (const value of [GUARDIAN_NAME, GUARDIAN_PHONE, ANSWER_TEXT]) expect(json).not.toContain(value);
  });
});
