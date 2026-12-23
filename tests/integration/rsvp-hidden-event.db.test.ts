import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventPermission, EventPrivacyType, EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";

/*
 * Registration must not confirm that a hidden event exists. An invite-only
 * event's page is a 404 for anyone who is not invited, so POST /api/rsvp and
 * the mobile POST /rsvp (both submitRsvpCore) answer it exactly like a slug
 * that does not exist. Only people who already see the event in their
 * dashboard (organisation members, its co-organisers) are told why.
 */

const suffix = randomUUID().replace(/-/g, "");
const orgSlug = `rsvp-hidden-${suffix}`;
const NOT_OPEN = { ok: false, error: "This event is not open for RSVP." };
const NOT_FOUND = { ok: false, error: "Event not found." };
const NOT_INVITED = { ok: false, error: "This event is invite-only. Use the email you were invited with." };
let organisationId = "";
let inviteOnlyEventId = "";
let inviteOnlyInstanceId = "";
const users = { invited: "", stranger: "", member: "", collaborator: "", otherEventCollaborator: "" };
const slugs = { inviteOnly: `invite-only-${suffix}`, open: `open-${suffix}`, draft: `draft-${suffix}`, unreleased: `unreleased-${suffix}`, missing: `missing-${suffix}` };

function event(slug: string, data: { privacyType?: EventPrivacyType; status?: EventStatus; released?: boolean } = {}) {
  return prisma.event.create({
    data: {
      organisationId, title: `Event ${slug}`, slug, timezone: "UTC",
      startDateTime: new Date("2035-01-01T10:00:00.000Z"), endDateTime: new Date("2035-01-01T12:00:00.000Z"),
      status: data.status ?? EventStatus.PUBLISHED, privacyType: data.privacyType ?? EventPrivacyType.PUBLIC,
      page: { create: { isPublished: data.released ?? true } },
    },
  });
}

const asGuest = (eventSlug: string, label = "guest") =>
  submitRsvpCore({ orgSlug, eventSlug, guestEmail: `${label}-${suffix}@example.test`, name: "Guest Person", answers: {} }, { userId: null });
const asUser = (eventSlug: string, user: keyof typeof users) => submitRsvpCore({ orgSlug, eventSlug, answers: {} }, { userId: users[user] });
const registrations = (eventId: string) => prisma.rSVP.count({ where: { eventId } });

describe.sequential("registration does not confirm a hidden event", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: "RSVP hidden", slug: orgSlug } })).id;
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = (await prisma.user.create({ data: { name: `Hidden ${key}`, email: `hidden-${key}-${suffix}@example.test`, emailVerified: new Date() } })).id;
    }
    await prisma.membership.create({ data: { userId: users.member, organisationId, role: "MEMBER" } });
    const inviteOnly = await event(slugs.inviteOnly, { privacyType: EventPrivacyType.INVITE_ONLY });
    inviteOnlyEventId = inviteOnly.id;
    await prisma.eventInvite.create({ data: { eventId: inviteOnly.id, email: `hidden-invited-${suffix}@example.test` } });
    await prisma.eventCollaborator.create({ data: { eventId: inviteOnly.id, userId: users.collaborator, permissions: [EventPermission.CHECK_IN] } });
    const open = await event(slugs.open);
    // A grant on another event of the organisation says nothing about this one.
    await prisma.eventCollaborator.create({ data: { eventId: open.id, userId: users.otherEventCollaborator, permissions: [EventPermission.CHECK_IN] } });
    await event(slugs.draft, { status: EventStatus.DRAFT });
    await event(slugs.unreleased, { released: false });
    const series = await prisma.eventSeries.create({
      data: { organisationId, title: "Invite-only series", slug: `series-${suffix}`, recurrenceRule: "FREQ=WEEKLY;COUNT=2", timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.INVITE_ONLY },
    });
    inviteOnlyInstanceId = (await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date("2035-02-01T10:00:00.000Z"), endDateTime: new Date("2035-02-01T11:00:00.000Z") } })).id;
    await prisma.seriesInvite.create({ data: { eventSeriesId: series.id, email: `hidden-invited-${suffix}@example.test` } });
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("answers a signed-out caller the same for an invite-only event as for a slug that does not exist", async () => {
    const missing = await asGuest(slugs.missing);
    expect(missing).toEqual(NOT_OPEN);
    await expect(asGuest(slugs.inviteOnly)).resolves.toEqual(missing);
    // The other hidden states already answered like this.
    await expect(asGuest(slugs.draft)).resolves.toEqual(missing);
    await expect(asGuest(slugs.unreleased)).resolves.toEqual(missing);
    // Not even the invited address is confirmed to a guest.
    await expect(submitRsvpCore({ orgSlug, eventSlug: slugs.inviteOnly, guestEmail: `hidden-invited-${suffix}@example.test`, name: "Guest Person", answers: {} }, { userId: null })).resolves.toEqual(missing);
    await expect(registrations(inviteOnlyEventId)).resolves.toBe(0);
  });

  it("answers a signed-in caller who is not invited, and has no tie to the event, the same way", async () => {
    const missing = await asUser(slugs.missing, "stranger");
    expect(missing).toEqual(NOT_OPEN);
    await expect(asUser(slugs.inviteOnly, "stranger")).resolves.toEqual(missing);
    await expect(asUser(slugs.inviteOnly, "otherEventCollaborator")).resolves.toEqual(missing);
    await expect(registrations(inviteOnlyEventId)).resolves.toBe(0);
  });

  it("still tells people who already see the event in their dashboard why they cannot register", async () => {
    await expect(asUser(slugs.inviteOnly, "member")).resolves.toEqual(NOT_INVITED);
    await expect(asUser(slugs.inviteOnly, "collaborator")).resolves.toEqual(NOT_INVITED);
    await expect(registrations(inviteOnlyEventId)).resolves.toBe(0);
  });

  it("still registers an invited account, and a guest on a public event", async () => {
    await expect(asUser(slugs.inviteOnly, "invited")).resolves.toMatchObject({ ok: true, data: { status: "CONFIRMED" } });
    await expect(asGuest(slugs.open)).resolves.toMatchObject({ ok: true, data: { status: "CONFIRMED" } });
    await expect(registrations(inviteOnlyEventId)).resolves.toBe(1);
  });

  it("answers an invite-only series date like an unknown date unless the caller is invited or sees the series", async () => {
    const date = (eventInstanceId: string, userId: string | null) =>
      submitRsvpCore({ orgSlug, eventInstanceId, ...(userId ? {} : { guestEmail: `series-guest-${suffix}@example.test`, name: "Guest Person" }) }, { userId });
    const missing = await date(`missing-${suffix}`, null);
    expect(missing).toEqual(NOT_FOUND);
    await expect(date(inviteOnlyInstanceId, null)).resolves.toEqual(missing);
    await expect(date(inviteOnlyInstanceId, users.stranger)).resolves.toEqual(missing);
    await expect(date(inviteOnlyInstanceId, users.collaborator)).resolves.toEqual(missing);
    await expect(date(inviteOnlyInstanceId, users.member)).resolves.toEqual(NOT_INVITED);
    await expect(date(inviteOnlyInstanceId, users.invited)).resolves.toMatchObject({ ok: true });
  });
});
