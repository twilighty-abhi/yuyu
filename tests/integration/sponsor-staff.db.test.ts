import { randomUUID } from "node:crypto";
import { ContentVisibility, EventPermission, EventPrivacyType, EventStatus, MembershipRole, Prisma, RegistrationMode, RsvpStatus, SponsorTier } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const webhooks = vi.hoisted(() => ({ emitted: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/webhooks/emit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/webhooks/emit")>()),
  emitWebhookEvent: (event: Record<string, unknown>) => void webhooks.emitted.push(event),
}));

import { prisma } from "@/lib/db";
import {
  addSponsorContact,
  addSponsorStaff,
  inviteSponsorContact,
  removeSponsorStaff,
  removeSponsorStaffFromPortal,
  revokeSponsorContactAccess,
  setSponsorStaffLimit,
} from "@/app/actions/sponsor-portal";
import { deleteWebsiteContent } from "@/app/actions/event-website";
import { loadSponsorPortalView } from "@/lib/core/sponsorPortalPublic";
import { loadSponsorPortalData } from "@/lib/eventDashboard/sponsorPortal";
import { cancelRsvpForUser, STAFF_PASS_CANCEL_ERROR } from "@/lib/core/rsvpCancel";
import { deleteRsvpForUser, updateRsvpRegistrationForUser } from "@/lib/core/rsvpAdmin";
import { findPersonRegistrationTx, submitRsvpCore } from "@/lib/rsvpCore";
import { countConfirmedForCapacity } from "@/lib/teamUnits";
import { anonymiseRegistrations } from "@/lib/personalData/run";
import { SPONSOR_PORTAL_INVITE_KIND } from "@/lib/sponsorPortalOutbox";
import { sponsorStaffAttendeeKey } from "@/lib/sponsorStaff";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { buildScope, loadAudienceMix, loadOrgAnalyticsRows, rowIds, withAnalyticsSnapshot } from "@/lib/orgAnalytics";
import { parseOrgAnalyticsFilters, resolveWindow } from "@/lib/orgAnalytics/filters";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const ORIGIN = "https://events.example.test";
const NO_PERMISSION = { ok: false, error: "You do not have permission to manage sponsors for this event." };
const CLOSED = { ok: false, error: "This sponsor portal link no longer works. Ask the organisers for a new one." };
const userIds: string[] = [];
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let memberId = "";
let sponsorManagerId = "";
let guestManagerId = "";
let ownerBId = "";
let counter = 0;

const as = (userId: string) => {
  identity.id = userId;
};

async function makeEvent(options: { capacity?: number | null; end?: Date; registrationMode?: RegistrationMode } = {}) {
  counter += 1;
  const end = options.end ?? new Date("2031-03-14T21:00:00.000Z");
  const event = await prisma.event.create({
    data: {
      organisationId: orgAId,
      title: `Staff event ${counter}`,
      slug: `staff-${counter}-${suffix}`,
      startDateTime: new Date(end.getTime() - 3 * 3_600_000),
      endDateTime: end,
      timezone: "Europe/London",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity ?? null,
      ...(options.registrationMode ? { registrationMode: options.registrationMode } : {}),
    },
  });
  await prisma.eventPage.create({ data: { eventId: event.id, isPublished: true } });
  return event;
}

async function makeSponsor(eventId: string, staffPassLimit = 0) {
  counter += 1;
  return prisma.eventSponsor.create({ data: { eventId, name: `Acme ${counter}`, tier: SponsorTier.GOLD, visibility: ContentVisibility.PUBLISHED, staffPassLimit } });
}

const target = (event: { id: string }, slug = orgASlug) => ({ organisationSlug: slug, eventId: event.id });

/** Add and invite a contact as the owner; returns the raw portal token read from the queued email. */
async function portalToken(event: { id: string }, sponsorId: string) {
  as(ownerId);
  const added = await addSponsorContact({ ...target(event), sponsorId, name: "Grace Contact", email: `contact-${++counter}-${suffix}@example.test` });
  if (!added.ok || !added.data) throw new Error("contact not added");
  expect((await inviteSponsorContact({ ...target(event), contactId: added.data.id })).ok).toBe(true);
  const message = await prisma.outboxMessage.findFirst({ where: { kind: SPONSOR_PORTAL_INVITE_KIND, payload: { path: ["contactId"], equals: added.data.id } }, orderBy: { createdAt: "desc" } });
  identity.id = "";
  return { token: (message!.payload as { token: string }).token, contactId: added.data.id };
}

/** A guest's own confirmed registration, made directly. */
async function guestRsvp(eventId: string, email: string) {
  return prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName: "Guest", attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED } });
}

const staffEmail = (label: string) => `${label}-${++counter}-${suffix}@example.test`;

async function violates(promise: Promise<unknown>) {
  await expect(promise).rejects.toThrow(/check constraint|violates|23514/i);
}

describe.sequential("sponsor staff passes", () => {
  beforeAll(async () => {
    orgASlug = `staff-a-${suffix}`;
    orgBSlug = `staff-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Example Makers", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const users = await Promise.all(
      ["owner", "member", "sponsors", "guests", "owner-b"].map((label) => prisma.user.create({ data: { name: `Staff ${label}`, email: `staff-${label}-${suffix}@example.test`, emailVerified: new Date() } })),
    );
    [ownerId, memberId, sponsorManagerId, guestManagerId, ownerBId] = users.map((user) => user.id);
    userIds.push(...users.map((user) => user.id));
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: memberId, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: ownerBId, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(() => {
    identity.id = "";
    webhooks.emitted.length = 0;
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("the organiser's limit", () => {
    it("is set by MANAGE_SPONSORS holders only, and every other caller gets the same refusal", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      await prisma.eventCollaborator.createMany({
        data: [
          { eventId: event.id, userId: sponsorManagerId, permissions: [EventPermission.MANAGE_SPONSORS] },
          // Guest management alone does not hand out sponsor passes.
          { eventId: event.id, userId: guestManagerId, permissions: Object.values(EventPermission).filter((permission) => permission !== EventPermission.MANAGE_SPONSORS) },
        ],
      });
      for (const [userId, limit] of [[ownerId, 2], [sponsorManagerId, 3]] as const) {
        as(userId);
        expect(await setSponsorStaffLimit({ ...target(event), sponsorId: sponsor.id, limit })).toEqual({ ok: true, data: { limit } });
      }
      for (const userId of [memberId, guestManagerId, ownerBId, ""]) {
        as(userId);
        expect(await setSponsorStaffLimit({ ...target(event), sponsorId: sponsor.id, limit: 50 })).toEqual(NO_PERMISSION);
      }
      // Another organisation's owner naming their own slug with this event.
      as(ownerBId);
      expect(await setSponsorStaffLimit({ ...target(event, orgBSlug), sponsorId: sponsor.id, limit: 50 })).toEqual(NO_PERMISSION);
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).staffPassLimit).toBe(3);

      as(ownerId);
      expect(await setSponsorStaffLimit({ ...target(event), sponsorId: sponsor.id, limit: 101 })).toMatchObject({ ok: false });
      expect(await setSponsorStaffLimit({ ...target(event), sponsorId: sponsor.id, limit: -1 })).toMatchObject({ ok: false });
      // A sponsor of another event is not found through this event.
      const otherEvent = await makeEvent();
      const otherSponsor = await makeSponsor(otherEvent.id);
      expect(await setSponsorStaffLimit({ ...target(event), sponsorId: otherSponsor.id, limit: 1 })).toEqual({ ok: false, error: "That sponsor is no longer on this event." });

      const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgAId, action: "SPONSOR_STAFF_LIMIT_SET", targetId: sponsor.id } });
      expect(audits.map((audit) => audit.metadata)).toEqual(expect.arrayContaining([{ limit: 2 }, { limit: 3 }]));
    });

    it("cannot go below the passes the sponsor already named", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 3);
      const { token } = await portalToken(event, sponsor.id);
      for (const label of ["ada", "bo"]) expect(await addSponsorStaff({ token, name: label, email: staffEmail(label) })).toEqual({ ok: true });
      as(ownerId);
      expect(await setSponsorStaffLimit({ ...target(event), sponsorId: sponsor.id, limit: 1 })).toEqual({ ok: false, error: "This sponsor already has 2 staff passes. Remove some first, or set 2 or more." });
      expect(await setSponsorStaffLimit({ ...target(event), sponsorId: sponsor.id, limit: 2 })).toMatchObject({ ok: true });
    });
  });

  describe("naming staff in the portal", () => {
    it("shows nothing and names nobody until the organisers give passes", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const { token } = await portalToken(event, sponsor.id);
      expect((await loadSponsorPortalView(token, ORIGIN))!.staff).toBeNull();
      expect(await addSponsorStaff({ token, name: "Ada", email: staffEmail("ada") })).toEqual({ ok: false, error: "The organisers have not given you any staff passes." });
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
    });

    it("issues a confirmed ticket outside capacity with the ticket email, a webhook and an audit without personal data", async () => {
      const event = await makeEvent({ capacity: 1 });
      const sponsor = await makeSponsor(event.id, 2);
      const { token } = await portalToken(event, sponsor.id);
      // The one guest place is taken.
      const guest = await submitRsvpCore({ orgSlug: orgASlug, eventSlug: event.slug, guestEmail: staffEmail("guest"), name: "Guest One", answers: {} }, { userId: null });
      expect(guest).toMatchObject({ ok: true, data: { status: RsvpStatus.CONFIRMED } });

      const email = staffEmail("ada");
      expect(await addSponsorStaff({ token, name: "Ada Booth", email: email.toUpperCase() })).toEqual({ ok: true });
      const pass = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, sponsorId: sponsor.id } });
      expect(pass).toMatchObject({ status: RsvpStatus.CONFIRMED, guestEmail: email, guestName: "Ada Booth", attendeeKey: sponsorStaffAttendeeKey(sponsor.id, email), isCrew: false, userId: null });
      expect(await countConfirmedForCapacity(prisma as unknown as Prisma.TransactionClient, event.id, RegistrationMode.INDIVIDUAL)).toBe(1);
      // The next guest is still waitlisted: the pass took no place.
      expect(await submitRsvpCore({ orgSlug: orgASlug, eventSlug: event.slug, guestEmail: staffEmail("late"), name: "Late", answers: {} }, { userId: null })).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });

      const ticketMail = await prisma.outboxMessage.findFirst({ where: { kind: "rsvp-confirmation", payload: { path: ["checkInToken"], equals: pass.checkInToken } } });
      expect(ticketMail).toMatchObject({ organisationId: orgAId });
      expect(ticketMail!.payload).toMatchObject({ to: email, status: RsvpStatus.CONFIRMED });
      expect(webhooks.emitted).toContainEqual({ type: "registration.created", rsvpId: pass.id });
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgAId, action: "SPONSOR_STAFF_ADDED", targetId: sponsor.id } });
      expect(audit.actorUserId).toBeNull();
      expect(JSON.stringify(audit)).not.toContain(email);
      expect(JSON.stringify(audit)).not.toContain(token);
      expect(JSON.stringify(audit)).not.toContain(pass.checkInToken);

      const view = (await loadSponsorPortalView(token, ORIGIN))!;
      expect(view.staff).toEqual({ limit: 2, open: true, passes: [{ id: pass.id, name: "Ada Booth", email: `${email[0]}•••@example.test`, checkedIn: false }] });
      expect(JSON.stringify(view)).not.toContain(pass.checkInToken);
      const dashboard = await loadSponsorPortalData(event.id);
      expect(dashboard.sponsors[0]).toMatchObject({ staffPassLimit: 2, staff: [{ id: pass.id, name: "Ada Booth", email, checkedInAt: null }] });

      const adoption = (await loadFeatureAdoption()).features.find((feature) => feature.key === "sponsorStaffPasses");
      expect(adoption).toMatchObject({ label: "Sponsor staff passes", group: "Organising" });
      expect(adoption!.organisations).toBeGreaterThanOrEqual(1);
    });

    it("holds the limit under concurrent adds", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 3);
      const { token } = await portalToken(event, sponsor.id);
      const results = await Promise.all(Array.from({ length: 7 }, (_, index) => addSponsorStaff({ token, name: `Person ${index}`, email: staffEmail(`p${index}`) })));
      expect(results.filter((result) => result.ok)).toHaveLength(3);
      expect(results.filter((result) => !result.ok).map((result) => (result as { error: string }).error)).toEqual(
        Array(4).fill("You have used all 3 staff passes. Remove someone first, or ask the organisers for more."),
      );
      expect(await prisma.rSVP.count({ where: { sponsorId: sponsor.id } })).toBe(3);
    });

    it("caps the passes sent in a day, removals included", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 1);
      const { token } = await portalToken(event, sponsor.id);
      // Nineteen passes already sent (and removed) today, as the audit trail records them.
      await prisma.auditEvent.createMany({ data: Array.from({ length: 19 }, () => ({ action: "SPONSOR_STAFF_ADDED", organisationId: orgAId, targetType: "EventSponsor", targetId: sponsor.id })) });
      expect(await addSponsorStaff({ token, name: "Twentieth", email: staffEmail("t") })).toEqual({ ok: true });
      const pass = await prisma.rSVP.findFirstOrThrow({ where: { sponsorId: sponsor.id } });
      expect(await removeSponsorStaffFromPortal({ token, staffId: pass.id })).toEqual({ ok: true });
      expect(await addSponsorStaff({ token, name: "One more", email: staffEmail("o") })).toEqual({ ok: false, error: "You have sent many staff passes today. Try again tomorrow, or ask the organisers." });
      expect(await prisma.rSVP.count({ where: { sponsorId: sponsor.id } })).toBe(0);
    });

    it("refuses a second pass for one address, and never touches or reveals someone's own registration", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const other = await makeSponsor(event.id, 5);
      const { token } = await portalToken(event, sponsor.id);
      const { token: otherToken } = await portalToken(event, other.id);
      const registered = staffEmail("registered");
      await guestRsvp(event.id, registered);
      const before = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, attendeeKey: `guest:${registered}` } });

      // The same answer as for anyone else: the sponsor learns nothing.
      expect(await addSponsorStaff({ token, name: "Already Here", email: registered })).toEqual({ ok: true });
      const after = await prisma.rSVP.findUniqueOrThrow({ where: { id: before.id } });
      expect(after).toEqual(before);
      expect(await prisma.rSVP.count({ where: { eventId: event.id, guestEmail: registered } })).toBe(2);

      expect(await addSponsorStaff({ token, name: "Again", email: registered.toUpperCase() })).toEqual({ ok: false, error: "This person already has one of your staff passes." });
      // Another sponsor may name the same person.
      expect(await addSponsorStaff({ token: otherToken, name: "Already Here", email: registered })).toEqual({ ok: true });
    });

    it("answers a person's own registration, never their staff pass, when both share an email", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const { token } = await portalToken(event, sponsor.id);
      // A sequential scan returns rows in insertion order, so an unordered lookup would answer the older row.
      const lookup = (email: string) =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL enable_indexscan = off");
          await tx.$executeRawUnsafe("SET LOCAL enable_bitmapscan = off");
          return findPersonRegistrationTx(tx, { eventId: event.id }, { email: email.toUpperCase(), userId: null });
        });

      // Own registration first, then the pass.
      const early = staffEmail("early");
      const earlyOwn = await guestRsvp(event.id, early);
      expect(await addSponsorStaff({ token, name: "Early", email: early })).toEqual({ ok: true });
      expect((await lookup(early))?.id).toBe(earlyOwn.id);

      // The pass first, then the person's own registration (for example added by an organiser later).
      const late = staffEmail("late");
      expect(await addSponsorStaff({ token, name: "Late", email: late })).toEqual({ ok: true });
      const latePass = await prisma.rSVP.findFirstOrThrow({ where: { sponsorId: sponsor.id, guestEmail: late } });
      await prisma.rSVP.update({ where: { id: latePass.id }, data: { createdAt: new Date(Date.now() - 60_000) } });
      const lateOwn = await guestRsvp(event.id, late);
      expect((await lookup(late))?.id).toBe(lateOwn.id);

      // With only the pass, the pass still counts as the person's registration.
      const only = staffEmail("only");
      expect(await addSponsorStaff({ token, name: "Only", email: only })).toEqual({ ok: true });
      const onlyPass = await prisma.rSVP.findFirstOrThrow({ where: { sponsorId: sponsor.id, guestEmail: only } });
      expect((await lookup(only))?.id).toBe(onlyPass.id);
    });

    it("refuses unknown, retired and closed links, and an ended or cancelled event", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const { token, contactId } = await portalToken(event, sponsor.id);
      expect(await addSponsorStaff({ token: "short", name: "Ada", email: staffEmail("a") })).toEqual(CLOSED);
      expect(await addSponsorStaff({ token: "A".repeat(43), name: "Ada", email: staffEmail("a") })).toEqual(CLOSED);
      expect(await addSponsorStaff({ token, name: "", email: staffEmail("a") })).toEqual({ ok: false, error: "Enter the person's name (up to 120 characters)." });
      expect(await addSponsorStaff({ token, name: "Ada", email: "nope" })).toEqual({ ok: false, error: "Enter a valid email address." });

      await prisma.event.update({ where: { id: event.id }, data: { status: EventStatus.CANCELLED } });
      expect(await addSponsorStaff({ token, name: "Ada", email: staffEmail("a") })).toEqual({ ok: false, error: "This event has ended or was cancelled, so staff passes can no longer change." });
      await prisma.event.update({ where: { id: event.id }, data: { status: EventStatus.PUBLISHED, endDateTime: new Date(Date.now() - 3_600_000), startDateTime: new Date(Date.now() - 7_200_000) } });
      expect(await addSponsorStaff({ token, name: "Ada", email: staffEmail("a") })).toEqual({ ok: false, error: "This event has ended or was cancelled, so staff passes can no longer change." });
      expect((await loadSponsorPortalView(token, ORIGIN))!.staff).toMatchObject({ open: false });

      as(ownerId);
      expect((await revokeSponsorContactAccess({ ...target(event), contactId })).ok).toBe(true);
      expect(await addSponsorStaff({ token, name: "Ada", email: staffEmail("a") })).toEqual(CLOSED);
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
    });
  });

  describe("removing staff passes", () => {
    it("lets a contact remove only their own sponsor's passes, before check-in and while the event runs", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const other = await makeSponsor(event.id, 5);
      const { token } = await portalToken(event, sponsor.id);
      const { token: otherToken } = await portalToken(event, other.id);
      await addSponsorStaff({ token, name: "Ada", email: staffEmail("ada") });
      await addSponsorStaff({ token, name: "Bo", email: staffEmail("bo") });
      await addSponsorStaff({ token: otherToken, name: "Cy", email: staffEmail("cy") });
      const [ada, bo] = await prisma.rSVP.findMany({ where: { sponsorId: sponsor.id }, orderBy: { guestName: "asc" } });
      const cy = await prisma.rSVP.findFirstOrThrow({ where: { sponsorId: other.id } });

      // Another sponsor's pass, and a guest's own registration, are "not on your list".
      expect(await removeSponsorStaffFromPortal({ token, staffId: cy!.id })).toEqual({ ok: false, error: "That person is no longer on your staff list." });
      const guest = await guestRsvp(event.id, staffEmail("guest"));
      expect(await removeSponsorStaffFromPortal({ token, staffId: guest.id })).toEqual({ ok: false, error: "That person is no longer on your staff list." });
      expect(await removeSponsorStaffFromPortal({ token: "A".repeat(43), staffId: ada!.id })).toEqual(CLOSED);

      await prisma.rSVP.update({ where: { id: bo!.id }, data: { checkedInAt: new Date() } });
      expect(await removeSponsorStaffFromPortal({ token, staffId: bo!.id })).toEqual({ ok: false, error: "This person has already checked in, so their pass stays. Ask the organisers if it must go." });

      webhooks.emitted.length = 0;
      expect(await removeSponsorStaffFromPortal({ token, staffId: ada!.id })).toEqual({ ok: true });
      expect(await prisma.rSVP.findUnique({ where: { id: ada!.id } })).toBeNull();
      expect(webhooks.emitted).toEqual([expect.objectContaining({ type: "registration.status_changed", rsvpId: ada!.id, status: "CANCELLED", previousStatus: RsvpStatus.CONFIRMED })]);
      expect(await prisma.rSVP.count({ where: { id: { in: [bo!.id, cy.id] } } })).toBe(2);
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgAId, action: "SPONSOR_STAFF_REMOVED", targetId: sponsor.id } });
      expect(audit.metadata).toEqual({ byOrganiser: false, checkedIn: false });
    });

    it("lets organisers remove any pass, checked in or not, and nobody else", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const { token } = await portalToken(event, sponsor.id);
      await addSponsorStaff({ token, name: "Ada", email: staffEmail("ada") });
      const pass = await prisma.rSVP.findFirstOrThrow({ where: { sponsorId: sponsor.id } });
      await prisma.rSVP.update({ where: { id: pass.id }, data: { checkedInAt: new Date() } });
      for (const userId of [memberId, ownerBId, ""]) {
        as(userId);
        expect(await removeSponsorStaff({ ...target(event), staffId: pass.id })).toEqual(NO_PERMISSION);
      }
      as(ownerBId);
      expect(await removeSponsorStaff({ ...target(event, orgBSlug), staffId: pass.id })).toEqual(NO_PERMISSION);
      as(ownerId);
      // A guest's own registration is not a staff pass.
      const guest = await guestRsvp(event.id, staffEmail("guest"));
      expect(await removeSponsorStaff({ ...target(event), staffId: guest.id })).toEqual({ ok: false, error: "That staff pass is no longer on this event." });
      expect(await removeSponsorStaff({ ...target(event), staffId: pass.id })).toEqual({ ok: true });
      expect(await prisma.rSVP.findUnique({ where: { id: pass.id } })).toBeNull();
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgAId, action: "SPONSOR_STAFF_REMOVED", targetId: sponsor.id } });
      expect(audit).toMatchObject({ actorUserId: ownerId, metadata: { byOrganiser: true, checkedIn: true } });
    });
  });

  describe("the guest flows", () => {
    it("refuse to cancel, edit or remove a staff pass, and keep it out of attendance questions", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const { token } = await portalToken(event, sponsor.id);
      await addSponsorStaff({ token, name: "Ada", email: staffEmail("ada") });
      const pass = await prisma.rSVP.findFirstOrThrow({ where: { sponsorId: sponsor.id } });
      expect(await cancelRsvpForUser(null, { checkInToken: pass.checkInToken })).toEqual({ ok: false, error: STAFF_PASS_CANCEL_ERROR });
      expect(await deleteRsvpForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id, rsvpId: pass.id })).toEqual({ ok: false, error: "This is a sponsor staff pass. Manage it from Event page → Sponsors." });
      expect(await updateRsvpRegistrationForUser(ownerId, { organisationSlug: orgASlug, eventId: event.id, rsvpId: pass.id, name: "Changed", guestEmail: "changed@example.test", answers: {} })).toMatchObject({
        ok: false,
      });
      expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: pass.id } })).toMatchObject({ guestName: "Ada", status: RsvpStatus.CONFIRMED });
    });

    it("lets the person register for themselves later without a second registration", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const { token } = await portalToken(event, sponsor.id);
      const email = staffEmail("ada");
      await addSponsorStaff({ token, name: "Ada", email });
      // The guest form answers as for a new sign-up and sends the existing ticket.
      expect(await submitRsvpCore({ orgSlug: orgASlug, eventSlug: event.slug, guestEmail: email, name: "Ada", answers: {} }, { userId: null })).toMatchObject({ ok: true });
      expect(await prisma.rSVP.count({ where: { eventId: event.id, guestEmail: email } })).toBe(1);
    });
  });

  describe("analytics", () => {
    it("gives staff passes their own audience-mix bucket, so the mix adds up to the confirmed total", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const { token } = await portalToken(event, sponsor.id);
      await guestRsvp(event.id, staffEmail("guest"));
      expect(await addSponsorStaff({ token, name: "Ada", email: staffEmail("ada") })).toEqual({ ok: true });
      expect(await addSponsorStaff({ token, name: "Bo", email: staffEmail("bo") })).toEqual({ ok: true });

      const now = new Date(Date.now() + 1_000);
      const { filters } = parseOrgAnalyticsFilters(new URLSearchParams("range=all&basis=activity"), { orgTimeZone: "UTC", now });
      const window = resolveWindow(filters, now);
      const range = { from: window.from, toExclusive: window.toExclusive };
      const { mix, eventIds } = await withAnalyticsSnapshot(async (db) => {
        const { rows } = await loadOrgAnalyticsRows(db, orgAId, filters, range);
        return { mix: await loadAudienceMix(db, buildScope(orgAId, filters, range), rows), eventIds: rowIds(rows).eventIds };
      });
      expect(eventIds).toContain(event.id);
      const confirmed = { eventId: { in: eventIds }, status: RsvpStatus.CONFIRMED, isCrew: false };
      expect(mix.sponsorStaff).toBe(await prisma.rSVP.count({ where: { ...confirmed, sponsorId: { not: null } } }));
      expect(mix.sponsorStaff).toBeGreaterThanOrEqual(2);
      const { crew: _crew, ...kinds } = mix;
      void _crew;
      expect(Object.values(kinds).reduce((sum, value) => sum + value, 0)).toBe(await prisma.rSVP.count({ where: confirmed }));
    });
  });

  describe("data integrity", () => {
    it("enforces the staff pass shape in the database and deletes passes only through Sponsors", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, 5);
      const base = { eventId: event.id, guestEmail: "x@example.test", guestName: "X", sponsorId: sponsor.id };
      await violates(prisma.rSVP.create({ data: { ...base, attendeeKey: sponsorStaffAttendeeKey(sponsor.id, "x@example.test"), status: RsvpStatus.WAITLISTED } }));
      await violates(prisma.rSVP.create({ data: { ...base, attendeeKey: "guest:x@example.test" } }));
      await violates(prisma.rSVP.create({ data: { ...base, attendeeKey: sponsorStaffAttendeeKey(sponsor.id, "x@example.test"), isCrew: true } }));
      await violates(prisma.rSVP.create({ data: { eventId: event.id, guestEmail: "y@example.test", attendeeKey: "sponsor:fake:y@example.test" } }));
      await violates(prisma.eventSponsor.update({ where: { id: sponsor.id }, data: { staffPassLimit: 101 } }));

      const { token } = await portalToken(event, sponsor.id);
      await addSponsorStaff({ token, name: "Ada", email: staffEmail("ada") });
      const pass = await prisma.rSVP.findFirstOrThrow({ where: { sponsorId: sponsor.id } });

      // Anonymising (account deletion, retention) keeps the row valid.
      await anonymiseRegistrations(prisma, [pass.id]);
      expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: pass.id } })).toMatchObject({ attendeeKey: `removed:${pass.id}`, sponsorId: sponsor.id, status: RsvpStatus.CONFIRMED });

      // Deleting the sponsor from Page & programme is refused while it has passes.
      as(ownerId);
      expect(await deleteWebsiteContent({ ...target(event), kind: "sponsor", id: sponsor.id })).toEqual({ ok: false, error: "This sponsor has 1 staff pass. Remove them in Event page → Sponsors first." });
      expect(await prisma.eventSponsor.count({ where: { id: sponsor.id } })).toBe(1);
      expect(await removeSponsorStaff({ ...target(event), staffId: pass.id })).toEqual({ ok: true });
      expect(await deleteWebsiteContent({ ...target(event), kind: "sponsor", id: sponsor.id })).toEqual({ ok: true });
      expect(await prisma.eventSponsor.count({ where: { id: sponsor.id } })).toBe(0);
    });
  });
});
