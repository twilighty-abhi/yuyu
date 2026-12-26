import { randomUUID } from "node:crypto";
import { ContentVisibility, EventPermission, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus, SponsorTier } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
  isTokenActionRateLimited: async () => false,
  isRegistrationRateLimited: async () => false,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import { addSponsorContact, inviteSponsorContact, revokeSponsorContactAccess } from "@/app/actions/sponsor-portal";
import {
  exportSponsorLeads,
  loadBoothTicketState,
  replaceSponsorBoothCode,
  setSponsorLeadCapture,
  shareAtSponsorBooth,
  shareWithSponsorOnTicket,
  withdrawSponsorShare,
} from "@/app/actions/sponsor-leads";
import { boothStateForUser, loadBoothView, loadTicketSponsorLeads } from "@/lib/core/sponsorLeads";
import { loadSponsorPortalView } from "@/lib/core/sponsorPortalPublic";
import { loadSponsorPortalData } from "@/lib/eventDashboard/sponsorPortal";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { anonymiseRegistrations } from "@/lib/personalData/run";
import { loadRegistrations } from "@/lib/personalData/exportLoaders";
import { SPONSOR_LEAD_CONSENT_VERSION, isSponsorBoothCodeShape } from "@/lib/sponsorLeads";
import { SPONSOR_PORTAL_INVITE_KIND } from "@/lib/sponsorPortalOutbox";
import { sponsorStaffAttendeeKey } from "@/lib/sponsorStaff";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const ORIGIN = "https://events.example.test";
const NO_PERMISSION = { ok: false, error: "You do not have permission to manage sponsors for this event." };
const NOT_TAKING = { ok: false, error: "This sponsor isn't taking details here right now." };
const NOT_REGISTERED = { ok: false, error: "We couldn't find a confirmed registration for this event." };
const SIGN_IN = { ok: false, error: "Sign in to the account you registered with to share your details." };
const NOT_ELIGIBLE = { ok: false, error: "This registration can't be used to share details with sponsors." };
const CONSENT = { consentVersion: SPONSOR_LEAD_CONSENT_VERSION };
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
let attendeeId = "";
let counter = 0;

const as = (userId: string) => {
  identity.id = userId;
};

async function makeEvent(options: { organisationId?: string; end?: Date; status?: EventStatus; released?: boolean } = {}) {
  counter += 1;
  const end = options.end ?? new Date("2031-05-14T21:00:00.000Z");
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? orgAId,
      title: `Leads event ${counter}`,
      slug: `leads-${counter}-${suffix}`,
      startDateTime: new Date(end.getTime() - 3 * 3_600_000),
      endDateTime: end,
      timezone: "Europe/London",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
    },
  });
  await prisma.eventPage.create({ data: { eventId: event.id, isPublished: options.released ?? true } });
  return event;
}

async function makeSponsor(eventId: string, options: { visibility?: ContentVisibility; staffPassLimit?: number; withCode?: boolean } = {}) {
  counter += 1;
  return prisma.eventSponsor.create({
    data: {
      eventId,
      name: `Acme ${counter}`,
      tier: SponsorTier.GOLD,
      visibility: options.visibility ?? ContentVisibility.PUBLISHED,
      staffPassLimit: options.staffPassLimit ?? 0,
      boothCode: options.withCode === false ? null : randomUUID().replace(/-/g, "").slice(0, 22),
    },
  });
}

const target = (event: { id: string }, slug = orgASlug) => ({ organisationSlug: slug, eventId: event.id });

async function guestRsvp(eventId: string, label: string, data: Partial<{ status: RsvpStatus; guardianRsvpId: string; sponsorId: string; userId: string }> = {}) {
  const email = `${label}-${++counter}-${suffix}@example.test`;
  const attendeeKey = data.userId ? `user:${data.userId}` : data.sponsorId ? sponsorStaffAttendeeKey(data.sponsorId, email) : data.guardianRsvpId ? `child:${data.guardianRsvpId}:1` : `guest:${email}`;
  const guardian = data.guardianRsvpId ? { guardianName: "Parent", guardianEmail: email, guardianConsentAt: new Date(), guardianConsentVersion: "test" } : {};
  return prisma.rSVP.create({ data: { eventId, guestEmail: email, guestName: `Guest ${label}`, attendeeKey, status: data.status ?? RsvpStatus.CONFIRMED, ...guardian, ...data } });
}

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

describe.sequential("sponsor leads", () => {
  beforeAll(async () => {
    orgASlug = `leads-a-${suffix}`;
    orgBSlug = `leads-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Example Makers", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const users = await Promise.all(
      ["owner", "member", "sponsors", "guests", "owner-b", "attendee"].map((label) =>
        prisma.user.create({ data: { name: `Leads ${label}`, email: `leads-${label}-${suffix}@example.test`, emailVerified: new Date() } }),
      ),
    );
    [ownerId, memberId, sponsorManagerId, guestManagerId, ownerBId, attendeeId] = users.map((user) => user.id);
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
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("the organiser's switch", () => {
    it("is turned on, replaced and off by MANAGE_SPONSORS holders only; everyone else gets the same refusal", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, { withCode: false });
      await prisma.eventCollaborator.createMany({
        data: [
          { eventId: event.id, userId: sponsorManagerId, permissions: [EventPermission.MANAGE_SPONSORS] },
          { eventId: event.id, userId: guestManagerId, permissions: Object.values(EventPermission).filter((permission) => permission !== EventPermission.MANAGE_SPONSORS) },
        ],
      });
      for (const userId of [memberId, guestManagerId, ownerBId, ""]) {
        as(userId);
        expect(await setSponsorLeadCapture({ ...target(event), sponsorId: sponsor.id, enabled: true })).toEqual(NO_PERMISSION);
        expect(await replaceSponsorBoothCode({ ...target(event), sponsorId: sponsor.id })).toEqual(NO_PERMISSION);
      }
      // Another organisation's owner naming their own slug with this event.
      as(ownerBId);
      expect(await setSponsorLeadCapture({ ...target(event, orgBSlug), sponsorId: sponsor.id, enabled: true })).toEqual(NO_PERMISSION);
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).boothCode).toBeNull();

      as(sponsorManagerId);
      expect(await replaceSponsorBoothCode({ ...target(event), sponsorId: sponsor.id })).toEqual({ ok: false, error: "Turn lead capture on first." });
      expect(await setSponsorLeadCapture({ ...target(event), sponsorId: sponsor.id, enabled: true })).toEqual({ ok: true, data: { enabled: true } });
      const first = (await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).boothCode;
      expect(isSponsorBoothCodeShape(first)).toBe(true);
      // Turning on again keeps the printed code.
      expect((await setSponsorLeadCapture({ ...target(event), sponsorId: sponsor.id, enabled: true })).ok).toBe(true);
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).boothCode).toBe(first);

      as(ownerId);
      expect(await replaceSponsorBoothCode({ ...target(event), sponsorId: sponsor.id })).toEqual({ ok: true });
      const second = (await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).boothCode;
      expect(second).not.toBe(first);
      expect(await loadBoothView(first)).toBeNull();
      expect(await loadBoothView(second)).toMatchObject({ sponsor: { id: sponsor.id }, open: true });

      const dashboard = await loadSponsorPortalData(event.id, ORIGIN);
      expect(dashboard.sponsors[0]).toMatchObject({ boothUrl: `${ORIGIN}/sponsor/booth/${second}`, leadCount: 0 });

      expect(await setSponsorLeadCapture({ ...target(event), sponsorId: sponsor.id, enabled: false })).toEqual({ ok: true, data: { enabled: false } });
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).boothCode).toBeNull();
      expect(await loadBoothView(second)).toBeNull();

      // A sponsor of another event is not reached through this event.
      const other = await makeEvent();
      const otherSponsor = await makeSponsor(other.id, { withCode: false });
      expect(await setSponsorLeadCapture({ ...target(event), sponsorId: otherSponsor.id, enabled: true })).toEqual({ ok: false, error: "That sponsor is no longer on this event." });

      // The audit trail never holds a booth code.
      const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgAId, action: { in: ["SPONSOR_LEAD_CAPTURE_SET", "SPONSOR_BOOTH_CODE_REPLACED"] }, targetId: sponsor.id } });
      expect(audits.map((audit) => audit.action).sort()).toEqual(["SPONSOR_BOOTH_CODE_REPLACED", "SPONSOR_LEAD_CAPTURE_SET", "SPONSOR_LEAD_CAPTURE_SET"]);
      expect(JSON.stringify(audits)).not.toContain(first!);
      expect(JSON.stringify(audits)).not.toContain(second!);
    });

    it("refuses a booth code that does not have the stored shape", async () => {
      const event = await makeEvent();
      await expect(prisma.eventSponsor.create({ data: { eventId: event.id, name: "Bad code", boothCode: "short" } })).rejects.toThrow(/check constraint|violates|23514/i);
    });
  });

  describe("the booth page", () => {
    it("is a 404 for malformed and unknown codes, sponsors without lead capture and events that are not live; closes a day after the event", async () => {
      expect(await loadBoothView("not a code")).toBeNull();
      expect(await loadBoothView("A".repeat(22))).toBeNull();
      const draft = await makeEvent({ status: EventStatus.DRAFT });
      expect(await loadBoothView((await makeSponsor(draft.id)).boothCode)).toBeNull();
      const unreleased = await makeEvent({ released: false });
      expect(await loadBoothView((await makeSponsor(unreleased.id)).boothCode)).toBeNull();
      const cancelled = await makeEvent({ status: EventStatus.CANCELLED });
      expect(await loadBoothView((await makeSponsor(cancelled.id)).boothCode)).toBeNull();

      const event = await makeEvent({ end: new Date("2030-01-10T18:00:00.000Z") });
      const sponsor = await makeSponsor(event.id, { visibility: ContentVisibility.DRAFT });
      // A hidden sponsor's own printed code still works: the code itself is the introduction.
      expect(await loadBoothView(sponsor.boothCode, new Date("2030-01-11T17:59:00.000Z"))).toMatchObject({ open: true, sponsor: { name: sponsor.name }, event: { orgSlug: orgASlug } });
      expect(await loadBoothView(sponsor.boothCode, new Date("2030-01-11T18:01:00.000Z"))).toMatchObject({ open: false });
    });
  });

  describe("sharing", () => {
    it("lets a signed-in guest share their own registration's chosen fields, change them, and withdraw", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const rsvp = await prisma.rSVP.create({ data: { eventId: event.id, userId: attendeeId, attendeeKey: `user:${attendeeId}`, status: RsvpStatus.CONFIRMED } });

      expect(await shareAtSponsorBooth({ boothCode: sponsor.boothCode, shareName: true, shareEmail: true, ...CONSENT })).toEqual({ ok: false, error: "Sign in, or open your ticket, to share your details." });
      as(attendeeId);
      const view = (await loadBoothView(sponsor.boothCode))!;
      expect(await boothStateForUser(attendeeId, view)).toEqual({ kind: "ready", name: "Leads attendee", email: `leads-attendee-${suffix}@example.test`, lead: null });
      expect(await shareAtSponsorBooth({ boothCode: sponsor.boothCode, shareName: false, shareEmail: false, ...CONSENT })).toEqual({ ok: false, error: "Choose at least one thing to share." });
      expect(await shareAtSponsorBooth({ boothCode: sponsor.boothCode, shareName: true, shareEmail: true, consentVersion: "2020-01-01" })).toEqual({ ok: false, error: "The wording on this page has changed. Reload the page and try again." });

      const shared = await shareAtSponsorBooth({ boothCode: sponsor.boothCode, shareName: false, shareEmail: true, ...CONSENT });
      expect(shared).toMatchObject({ ok: true, data: { shareName: false, shareEmail: true } });
      const lead = await prisma.sponsorLead.findUniqueOrThrow({ where: { sponsorId_rsvpId: { sponsorId: sponsor.id, rsvpId: rsvp.id } } });
      expect(lead).toMatchObject({ sharesName: false, sharesEmail: true, consentVersion: SPONSOR_LEAD_CONSENT_VERSION });

      // Sharing again updates the same lead.
      expect(await shareAtSponsorBooth({ boothCode: sponsor.boothCode, shareName: true, shareEmail: true, ...CONSENT })).toMatchObject({ ok: true, data: { leadId: lead.id, shareName: true } });
      expect(await prisma.sponsorLead.count({ where: { sponsorId: sponsor.id } })).toBe(1);

      // Audits record the sponsor and the fields only: no actor, no registration, no code.
      const audits = await prisma.auditEvent.findMany({ where: { action: "SPONSOR_LEAD_SHARED", targetId: sponsor.id } });
      expect(audits).toHaveLength(2);
      for (const audit of audits) {
        expect(audit.actorUserId).toBeNull();
        expect(JSON.stringify(audit)).not.toContain(rsvp.id);
        expect(JSON.stringify(audit)).not.toContain(sponsor.boothCode!);
      }

      // Another signed-in person cannot withdraw it.
      as(memberId);
      expect(await withdrawSponsorShare({ leadId: lead.id })).toMatchObject({ ok: false });
      as(attendeeId);
      expect(await withdrawSponsorShare({ leadId: lead.id })).toEqual({ ok: true });
      expect(await prisma.sponsorLead.count({ where: { sponsorId: sponsor.id } })).toBe(0);
      expect(await prisma.auditEvent.count({ where: { action: "SPONSOR_LEAD_WITHDRAWN", targetId: sponsor.id, actorUserId: null } })).toBe(1);
    });

    it("never reaches another event's registration through a booth code, and refuses people who are not registered", async () => {
      const eventA = await makeEvent();
      const eventB = await makeEvent({ organisationId: orgBId });
      const sponsorB = await makeSponsor(eventB.id);
      await prisma.rSVP.create({ data: { eventId: eventA.id, userId: attendeeId, attendeeKey: `user:${attendeeId}`, status: RsvpStatus.CONFIRMED } });
      const ticketA = await guestRsvp(eventA.id, "ticket-a");
      as(attendeeId);
      expect(await shareAtSponsorBooth({ boothCode: sponsorB.boothCode, shareName: true, shareEmail: true, ...CONSENT })).toEqual(NOT_REGISTERED);
      identity.id = "";
      expect(await shareAtSponsorBooth({ ticketToken: ticketA.checkInToken, boothCode: sponsorB.boothCode, shareName: true, shareEmail: true, ...CONSENT })).toEqual(NOT_REGISTERED);
      expect(await shareWithSponsorOnTicket({ ticketToken: ticketA.checkInToken, sponsorId: sponsorB.id, shareName: true, shareEmail: true, ...CONSENT })).toEqual(NOT_REGISTERED);
      expect(await loadBoothTicketState({ boothCode: sponsorB.boothCode, ticketToken: ticketA.checkInToken })).toEqual({ ok: true, data: { kind: "none" } });
      expect(await prisma.sponsorLead.count({ where: { sponsorId: sponsorB.id } })).toBe(0);
    });

    it("lets a guest share from their ticket with a published sponsor that takes details, masking their address on the booth page", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const hidden = await makeSponsor(event.id, { visibility: ContentVisibility.DRAFT });
      const off = await makeSponsor(event.id, { withCode: false });
      const ticket = await guestRsvp(event.id, "ticket");

      const state = await loadBoothTicketState({ boothCode: sponsor.boothCode, ticketToken: ticket.checkInToken });
      expect(state).toEqual({ ok: true, data: { kind: "ready", name: "Guest ticket", email: expect.stringMatching(/^t•••@example\.test$/), lead: null } });

      expect(await shareWithSponsorOnTicket({ ticketToken: ticket.checkInToken, sponsorId: hidden.id, shareName: true, shareEmail: true, ...CONSENT })).toEqual(NOT_TAKING);
      expect(await shareWithSponsorOnTicket({ ticketToken: ticket.checkInToken, sponsorId: off.id, shareName: true, shareEmail: true, ...CONSENT })).toEqual(NOT_TAKING);
      // Without a ticket token the ticket action does nothing, even signed in.
      as(attendeeId);
      expect(await shareWithSponsorOnTicket({ sponsorId: sponsor.id, shareName: true, shareEmail: true, ...CONSENT })).toEqual({ ok: false, error: "Open your ticket to share your details." });
      identity.id = "";
      expect(await shareWithSponsorOnTicket({ ticketToken: ticket.checkInToken, sponsorId: sponsor.id, shareName: true, shareEmail: false, ...CONSENT })).toMatchObject({ ok: true });

      const listed = await loadTicketSponsorLeads({ id: ticket.id, eventId: event.id });
      expect(listed!.sponsors.map((row) => row.id)).toEqual([sponsor.id]);
      expect(listed!.leads).toEqual([expect.objectContaining({ sponsorId: sponsor.id, shareName: true, shareEmail: false })]);

      // Another ticket of the same event cannot withdraw it; the holder can, with the ticket alone.
      const other = await guestRsvp(event.id, "other");
      const leadId = listed!.leads[0]!.leadId;
      expect(await withdrawSponsorShare({ ticketToken: other.checkInToken, leadId })).toMatchObject({ ok: false });
      expect(await withdrawSponsorShare({ ticketToken: ticket.checkInToken, leadId })).toEqual({ ok: true });
      expect(await loadTicketSponsorLeads({ id: ticket.id, eventId: event.id })).toMatchObject({ leads: [] });
    });

    it("needs the account signed in for an account's ticket, and refuses children, waitlisted guests and the sponsor's own staff", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, { staffPassLimit: 5 });
      const otherSponsor = await makeSponsor(event.id, { staffPassLimit: 5 });
      const accountTicket = await prisma.rSVP.create({ data: { eventId: event.id, userId: attendeeId, attendeeKey: `user:${attendeeId}`, status: RsvpStatus.CONFIRMED } });
      const share = (ticketToken: string, sponsorId = sponsor.id) => shareWithSponsorOnTicket({ ticketToken, sponsorId, shareName: true, shareEmail: true, ...CONSENT });

      expect(await share(accountTicket.checkInToken)).toEqual(SIGN_IN);
      as(memberId);
      expect(await share(accountTicket.checkInToken)).toEqual(SIGN_IN);
      expect(await loadBoothTicketState({ boothCode: sponsor.boothCode, ticketToken: accountTicket.checkInToken })).toEqual({ ok: true, data: { kind: "sign-in" } });
      as(attendeeId);
      expect(await share(accountTicket.checkInToken)).toMatchObject({ ok: true });
      identity.id = "";

      const parent = await guestRsvp(event.id, "parent");
      const child = await guestRsvp(event.id, "child", { guardianRsvpId: parent.id });
      const waitlisted = await guestRsvp(event.id, "waiting", { status: RsvpStatus.WAITLISTED });
      const ownStaff = await guestRsvp(event.id, "staff", { sponsorId: sponsor.id });
      const otherStaff = await guestRsvp(event.id, "visiting-staff", { sponsorId: otherSponsor.id });
      expect(await share(child.checkInToken)).toEqual(NOT_ELIGIBLE);
      expect(await share(waitlisted.checkInToken)).toEqual(NOT_ELIGIBLE);
      expect(await share(ownStaff.checkInToken)).toEqual(NOT_ELIGIBLE);
      // Staff of one sponsor may visit another sponsor's stand.
      expect(await share(otherStaff.checkInToken)).toMatchObject({ ok: true });
      expect(await share(parent.checkInToken)).toMatchObject({ ok: true });
      expect(await prisma.sponsorLead.count({ where: { sponsorId: sponsor.id } })).toBe(3);
    });

    it("stops after the window and when lead capture is turned off, while earlier leads stay until withdrawn", async () => {
      const ended = await makeEvent({ end: new Date(Date.now() - 25 * 3_600_000) });
      const endedSponsor = await makeSponsor(ended.id);
      const late = await guestRsvp(ended.id, "late");
      expect(await shareWithSponsorOnTicket({ ticketToken: late.checkInToken, sponsorId: endedSponsor.id, shareName: true, shareEmail: true, ...CONSENT })).toEqual({ ok: false, error: "Sharing with this event's sponsors has closed." });

      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, { withCode: false });
      as(ownerId);
      await setSponsorLeadCapture({ ...target(event), sponsorId: sponsor.id, enabled: true });
      const code = (await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).boothCode!;
      identity.id = "";
      const ticket = await guestRsvp(event.id, "early");
      expect(await shareAtSponsorBooth({ ticketToken: ticket.checkInToken, boothCode: code, shareName: true, shareEmail: true, ...CONSENT })).toMatchObject({ ok: true });
      as(ownerId);
      await setSponsorLeadCapture({ ...target(event), sponsorId: sponsor.id, enabled: false });
      identity.id = "";
      const second = await guestRsvp(event.id, "after");
      expect(await shareAtSponsorBooth({ ticketToken: second.checkInToken, boothCode: code, shareName: true, shareEmail: true, ...CONSENT })).toEqual(NOT_TAKING);
      expect(await shareWithSponsorOnTicket({ ticketToken: second.checkInToken, sponsorId: sponsor.id, shareName: true, shareEmail: true, ...CONSENT })).toEqual(NOT_TAKING);
      // The earlier lead stays and can still be withdrawn from the ticket.
      const listed = await loadTicketSponsorLeads({ id: ticket.id, eventId: event.id });
      expect(listed).toMatchObject({ sponsors: [], leads: [expect.objectContaining({ sponsorId: sponsor.id })] });
      expect(await loadTicketSponsorLeads({ id: second.id, eventId: event.id })).toBeNull();
      expect(await withdrawSponsorShare({ ticketToken: ticket.checkInToken, leadId: listed!.leads[0]!.leadId })).toEqual({ ok: true });
    });

    it("keeps one lead when the same guest confirms several times at once", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const ticket = await guestRsvp(event.id, "double-tap");
      const results = await Promise.all(
        Array.from({ length: 6 }, () => shareAtSponsorBooth({ ticketToken: ticket.checkInToken, boothCode: sponsor.boothCode, shareName: true, shareEmail: true, ...CONSENT })),
      );
      expect(results.every((result) => result.ok)).toBe(true);
      expect(await prisma.sponsorLead.count({ where: { sponsorId: sponsor.id, rsvpId: ticket.id } })).toBe(1);
    });
  });

  describe("the sponsor's portal", () => {
    it("shows and downloads only its own leads with the chosen fields, and ends with the registration", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const rival = await makeSponsor(event.id);
      const named = await guestRsvp(event.id, "named");
      const emailOnly = await guestRsvp(event.id, "emailonly");
      const rivalsGuest = await guestRsvp(event.id, "rival");
      const share = (ticketToken: string, sponsorId: string, shareName: boolean, shareEmail: boolean) => shareWithSponsorOnTicket({ ticketToken, sponsorId, shareName, shareEmail, ...CONSENT });
      expect((await share(named.checkInToken, sponsor.id, true, false)).ok).toBe(true);
      expect((await share(emailOnly.checkInToken, sponsor.id, false, true)).ok).toBe(true);
      expect((await share(rivalsGuest.checkInToken, rival.id, true, true)).ok).toBe(true);

      const { token, contactId } = await portalToken(event, sponsor.id);
      const view = (await loadSponsorPortalView(token, ORIGIN))!;
      expect(view.leads).toMatchObject({ boothCode: sponsor.boothCode, open: true, total: 2 });
      expect(view.leads!.leads.map(({ name, email }) => ({ name, email })).sort((a, b) => String(a.email).localeCompare(String(b.email)))).toEqual([
        { name: "Guest named", email: null },
        { name: null, email: emailOnly.guestEmail },
      ].sort((a, b) => String(a.email).localeCompare(String(b.email))));
      expect(JSON.stringify(view.leads)).not.toContain(rivalsGuest.guestEmail!);
      expect(JSON.stringify(view.leads)).not.toContain(named.guestEmail!);
      expect(JSON.stringify(view.leads)).not.toContain(named.checkInToken);

      const exported = await exportSponsorLeads({ token });
      expect(exported).toMatchObject({ ok: true, data: { count: 2 } });
      if (!exported.ok || !exported.data) throw new Error("export failed");
      expect(exported.data.filename).toMatch(/^leads-acme-\d+-leads-event-\d+-\d{4}-\d{2}-\d{2}\.csv$/);
      expect(exported.data.csv.split("\n")[0]).toBe("Name,Email,Shared at (UTC)");
      expect(exported.data.csv).toContain("Guest named,,");
      expect(exported.data.csv).toContain(`,${emailOnly.guestEmail},`);
      expect(exported.data.csv).not.toContain(rivalsGuest.guestEmail!);
      expect(await prisma.auditEvent.findFirst({ where: { action: "SPONSOR_LEADS_EXPORTED", targetId: sponsor.id } })).toMatchObject({ metadata: { count: 2 }, actorUserId: null });

      // Anonymising a registration deletes its lead; cancelling deletes it by the cascade.
      await anonymiseRegistrations(prisma, [named.id]);
      await prisma.rSVP.delete({ where: { id: emailOnly.id } });
      expect(await prisma.sponsorLead.count({ where: { sponsorId: sponsor.id } })).toBe(0);
      expect((await loadSponsorPortalView(token, ORIGIN))!.leads).toMatchObject({ total: 0, leads: [] });

      // A link that no longer works downloads nothing.
      as(ownerId);
      expect((await revokeSponsorContactAccess({ ...target(event), contactId })).ok).toBe(true);
      identity.id = "";
      expect(await exportSponsorLeads({ token })).toEqual({ ok: false, error: "This sponsor portal link no longer works. Ask the organisers for a new one." });
      expect(await exportSponsorLeads({ token: "short" })).toMatchObject({ ok: false });
    });

    it("shows no Leads card while lead capture is off and nobody shared; organisers see counts only", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, { withCode: false });
      const { token } = await portalToken(event, sponsor.id);
      expect((await loadSponsorPortalView(token, ORIGIN))!.leads).toBeNull();

      const withCode = await makeSponsor(event.id);
      const guest = await guestRsvp(event.id, "counted");
      expect((await shareWithSponsorOnTicket({ ticketToken: guest.checkInToken, sponsorId: withCode.id, shareName: true, shareEmail: true, ...CONSENT })).ok).toBe(true);
      const row = (await loadSponsorPortalData(event.id, ORIGIN)).sponsors.find((item) => item.id === withCode.id)!;
      expect(row.leadCount).toBe(1);
      expect(JSON.stringify(row)).not.toContain(guest.guestEmail!);

      const adoption = (await loadFeatureAdoption()).features.find((feature) => feature.key === "sponsorLeads");
      expect(adoption).toMatchObject({ label: "Sponsor lead capture", group: "Organising" });
      expect(adoption!.organisations).toBeGreaterThanOrEqual(1);
    });
  });

  describe("personal data", () => {
    it("puts shares in the account's personal export and removes them when the account's registrations are anonymised", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const rsvp = await prisma.rSVP.create({ data: { eventId: event.id, userId: ownerBId, attendeeKey: `user:${ownerBId}`, status: RsvpStatus.CONFIRMED } });
      as(ownerBId);
      expect((await shareAtSponsorBooth({ boothCode: sponsor.boothCode, shareName: true, shareEmail: false, ...CONSENT })).ok).toBe(true);
      const user = await prisma.user.findUniqueOrThrow({ where: { id: ownerBId } });
      const registrations = await loadRegistrations(prisma, { userId: ownerBId, user } as Parameters<typeof loadRegistrations>[1]);
      const exported = registrations.find((row) => row.id === rsvp.id)!;
      expect(exported.sponsorLeads).toEqual([expect.objectContaining({ sharesName: true, sharesEmail: false, consentVersion: SPONSOR_LEAD_CONSENT_VERSION, sponsor: { name: sponsor.name } })]);
      expect(JSON.stringify(exported.sponsorLeads)).not.toContain(sponsor.boothCode!);
      await anonymiseRegistrations(prisma, [rsvp.id]);
      expect(await prisma.sponsorLead.count({ where: { rsvpId: rsvp.id } })).toBe(0);
    });
  });
});
