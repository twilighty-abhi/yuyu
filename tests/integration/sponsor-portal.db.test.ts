import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { ContentVisibility, EventPermission, EventPrivacyType, EventStatus, MembershipRole, Prisma, SponsorTier } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => {
  // Store logos and files in the database provider: CI sets S3_* for the build, with no bucket behind it.
  delete process.env.S3_BUCKET;
  delete process.env.S3_REGION;
  return { id: "" };
});
const sent = vi.hoisted(() => ({ invites: [] as Array<Record<string, unknown>>, kits: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/email/sponsorPortal", () => ({
  sendSponsorPortalInviteEmail: async (params: Record<string, unknown>) => void sent.invites.push(params),
  sendSponsorShareKitEmail: async (params: Record<string, unknown>) => void sent.kits.push(params),
}));

import { prisma } from "@/lib/db";
import {
  addSponsorContact,
  deleteSponsorDeliverable,
  emailSponsorShareKit,
  inviteSponsorContact,
  removeSponsorContact,
  reviewSponsorDeliverable,
  reviewSponsorRevision,
  revokeSponsorContactAccess,
  saveSponsorDeliverable,
  submitSponsorDeliverable,
  submitSponsorProfile,
} from "@/app/actions/sponsor-portal";
import { inviteSponsorContactForUser, loadSponsorFileForUser } from "@/lib/core/sponsorPortal";
import { loadSponsorPortalView } from "@/lib/core/sponsorPortalPublic";
import { loadSponsorPortalData } from "@/lib/eventDashboard/sponsorPortal";
import { deliverSponsorPortalMessage, SPONSOR_PORTAL_INVITE_KIND, SPONSOR_SHARE_KIT_KIND } from "@/lib/sponsorPortalOutbox";
import { hashSponsorPortalToken } from "@/lib/sponsorPortalToken";
import { SPONSOR_CONTACTS_MAX, SPONSOR_PORTAL_DAYS_AFTER_EVENT } from "@/lib/sponsorPortal";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { loadMe } from "@/lib/mobile/account";
import { listOrgEvents } from "@/lib/mobile/organiser";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const ORIGIN = "https://events.example.test";
const userIds: string[] = [];
let orgAId = "";
let orgASlug = "";
let orgBId = "";
let orgBSlug = "";
let ownerId = "";
let adminId = "";
let memberId = "";
let sponsorManagerId = "";
let editorId = "";
let ownerBId = "";
let counter = 0;

const as = (userId: string) => {
  identity.id = userId;
};

async function makeEvent(options: { organisationId?: string; end?: Date; kits?: boolean; status?: EventStatus } = {}) {
  counter += 1;
  const status = options.status ?? EventStatus.PUBLISHED;
  const end = options.end ?? new Date("2031-03-14T21:00:00.000Z");
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? orgAId,
      title: `Sponsor event ${counter}`,
      slug: `sponsor-${counter}-${suffix}`,
      startDateTime: new Date(end.getTime() - 3 * 3_600_000),
      endDateTime: end,
      timezone: "Europe/London",
      status,
      privacyType: EventPrivacyType.PUBLIC,
    },
  });
  await prisma.eventPage.create({ data: { eventId: event.id, isPublished: status === EventStatus.PUBLISHED, shareKitsEnabled: options.kits ?? true } });
  return event;
}

async function makeSponsor(eventId: string, tier: SponsorTier = SponsorTier.GOLD, visibility: ContentVisibility = ContentVisibility.PUBLISHED) {
  counter += 1;
  return prisma.eventSponsor.create({ data: { eventId, name: `Acme ${counter}`, tier, visibility, description: "Original text", websiteUrl: "https://acme.example.test" } });
}

const target = (event: { id: string }, slug = orgASlug) => ({ organisationSlug: slug, eventId: event.id });

/** Add a contact as the owner and invite them; returns the contact id and its raw token, read from the queued email. */
async function invitedContact(event: { id: string }, sponsorId: string, email = `contact-${++counter}-${suffix}@example.test`) {
  as(ownerId);
  const added = await addSponsorContact({ ...target(event), sponsorId, name: "Grace Contact", email });
  if (!added.ok || !added.data) throw new Error("contact not added");
  const invited = await inviteSponsorContact({ ...target(event), contactId: added.data.id });
  expect(invited.ok).toBe(true);
  const message = await prisma.outboxMessage.findFirst({ where: { kind: SPONSOR_PORTAL_INVITE_KIND, payload: { path: ["contactId"], equals: added.data.id } }, orderBy: { createdAt: "desc" } });
  const token = (message!.payload as { token: string }).token;
  return { contactId: added.data.id, token, email };
}

function form(values: Record<string, string | Blob>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

const pngBytes = () => sharp({ create: { width: 40, height: 20, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } }).png().toBuffer();

describe.sequential("sponsor portal", () => {
  beforeAll(async () => {
    orgASlug = `sponsors-a-${suffix}`;
    orgBSlug = `sponsors-b-${suffix}`;
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: "Example Makers", slug: orgASlug } }),
      prisma.organisation.create({ data: { name: "Other Makers", slug: orgBSlug } }),
    ]);
    orgAId = orgA.id;
    orgBId = orgB.id;
    const users = await Promise.all(
      ["owner", "admin", "member", "sponsors", "editor", "owner-b"].map((label) => prisma.user.create({ data: { name: `Sponsor ${label}`, email: `sponsor-${label}-${suffix}@example.test`, emailVerified: new Date() } })),
    );
    [ownerId, adminId, memberId, sponsorManagerId, editorId, ownerBId] = users.map((user) => user.id);
    userIds.push(...users.map((user) => user.id));
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgAId, role: MembershipRole.OWNER },
        { userId: adminId, organisationId: orgAId, role: MembershipRole.ADMIN },
        { userId: memberId, organisationId: orgAId, role: MembershipRole.MEMBER },
        { userId: ownerBId, organisationId: orgBId, role: MembershipRole.OWNER },
      ],
    });
  });

  beforeEach(() => {
    identity.id = "";
    sent.invites.length = 0;
    sent.kits.length = 0;
  });

  afterAll(async () => {
    const orgIds = [orgAId, orgBId].filter(Boolean);
    await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  describe("who may manage sponsors", () => {
    it("allows owners, admins and MANAGE_SPONSORS co-organisers, and refuses everyone else the same way", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      await prisma.eventCollaborator.createMany({
        data: [
          { eventId: event.id, userId: sponsorManagerId, permissions: [EventPermission.MANAGE_SPONSORS] },
          // Every other grant, including the one that edits sponsors on the page.
          { eventId: event.id, userId: editorId, permissions: Object.values(EventPermission).filter((permission) => permission !== EventPermission.MANAGE_SPONSORS) },
        ],
      });
      for (const userId of [ownerId, adminId, sponsorManagerId]) {
        as(userId);
        const result = await addSponsorContact({ ...target(event), sponsorId: sponsor.id, name: "Ada", email: `ada-${userId}@example.test` });
        expect(result.ok, userId).toBe(true);
      }
      for (const userId of [memberId, editorId, ownerBId, ""]) {
        as(userId);
        const result = await addSponsorContact({ ...target(event), sponsorId: sponsor.id, name: "Eve", email: `eve-${userId || "anon"}@example.test` });
        expect(result).toEqual({ ok: false, error: "You do not have permission to manage sponsors for this event." });
        expect(await saveSponsorDeliverable({ ...target(event), title: "Logo" })).toMatchObject({ ok: false });
        expect(await emailSponsorShareKit({ ...target(event), sponsorId: sponsor.id })).toMatchObject({ ok: false });
      }
      // Another organisation's owner naming their own slug with this event.
      as(ownerBId);
      expect(await addSponsorContact({ ...target(event, orgBSlug), sponsorId: sponsor.id, name: "Eve", email: "eve-b@example.test" })).toMatchObject({ ok: false });
      expect(await prisma.eventSponsorContact.count({ where: { sponsorId: sponsor.id } })).toBe(3);
    });

    it("lets a custom role with events.manage manage sponsors, and no other custom role", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const [eventsRole, guestsRole] = await Promise.all([
        prisma.organisationRole.create({ data: { organisationId: orgAId, name: `Event leads ${suffix}`, permissions: ["events.manage"] } }),
        // Guest management covers the guest-facing grants, never this one.
        prisma.organisationRole.create({ data: { organisationId: orgAId, name: `Door team ${suffix}`, permissions: ["guests.manage", "guests.email", "events.publish", "analytics.view"] } }),
      ]);
      const [lead, door] = await Promise.all(
        ["lead", "door"].map((label) => prisma.user.create({ data: { name: `Sponsor ${label}`, email: `sponsor-${label}-${suffix}@example.test`, emailVerified: new Date() } })),
      );
      userIds.push(lead.id, door.id);
      await prisma.membership.createMany({
        data: [
          { userId: lead.id, organisationId: orgAId, role: MembershipRole.MEMBER, customRoleId: eventsRole.id },
          { userId: door.id, organisationId: orgAId, role: MembershipRole.MEMBER, customRoleId: guestsRole.id },
        ],
      });
      as(lead.id);
      expect(await addSponsorContact({ ...target(event), sponsorId: sponsor.id, name: "Ada", email: `ada-lead-${suffix}@example.test` })).toMatchObject({ ok: true });
      expect(await saveSponsorDeliverable({ ...target(event), title: "Logo" })).toMatchObject({ ok: true });
      as(door.id);
      expect(await addSponsorContact({ ...target(event), sponsorId: sponsor.id, name: "Eve", email: `eve-door-${suffix}@example.test` })).toEqual({ ok: false, error: "You do not have permission to manage sponsors for this event." });
      const submission = await prisma.eventSponsorDeliverableSubmission.create({
        data: { deliverableId: (await prisma.eventSponsorDeliverable.findFirstOrThrow({ where: { eventId: event.id } })).id, sponsorId: sponsor.id, status: "SUBMITTED", submittedAt: new Date(), fileKey: `organisations/${orgAId}/sponsor-files/${crypto.randomUUID()}`, fileName: "a.pdf", fileType: "application/pdf", fileSize: 8 },
      });
      expect(await loadSponsorFileForUser(door.id, event.id, submission.id)).toBeNull();
      // An archived role keeps nothing (the member falls back to the plain Member role).
      await prisma.organisationRole.update({ where: { id: eventsRole.id }, data: { archivedAt: new Date() } });
      as(lead.id);
      expect(await addSponsorContact({ ...target(event), sponsorId: sponsor.id, name: "Bob", email: `bob-lead-${suffix}@example.test` })).toMatchObject({ ok: false });
    });

    it("never reaches a sponsor, contact or deliverable of another event through this event", async () => {
      const event = await makeEvent();
      const other = await makeEvent();
      const otherSponsor = await makeSponsor(other.id);
      const otherContact = await prisma.eventSponsorContact.create({ data: { sponsorId: otherSponsor.id, name: "Other", email: `other-${suffix}@example.test` } });
      const otherDeliverable = await prisma.eventSponsorDeliverable.create({ data: { eventId: other.id, title: "Other logo" } });
      as(ownerId);
      expect(await addSponsorContact({ ...target(event), sponsorId: otherSponsor.id, name: "X", email: "x@example.test" })).toMatchObject({ ok: false, error: "That sponsor is no longer on this event." });
      expect(await inviteSponsorContact({ ...target(event), contactId: otherContact.id })).toMatchObject({ ok: false });
      expect(await revokeSponsorContactAccess({ ...target(event), contactId: otherContact.id })).toMatchObject({ ok: false });
      expect(await removeSponsorContact({ ...target(event), contactId: otherContact.id })).toMatchObject({ ok: false });
      expect(await saveSponsorDeliverable({ ...target(event), id: otherDeliverable.id, title: "Hijack" })).toMatchObject({ ok: false });
      expect(await deleteSponsorDeliverable({ ...target(event), deliverableId: otherDeliverable.id })).toMatchObject({ ok: false });
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId: otherDeliverable.id, sponsorId: otherSponsor.id, decision: "accept", seenSubmittedAt: null })).toMatchObject({ ok: false });
      expect(await prisma.eventSponsorContact.findUnique({ where: { id: otherContact.id } })).toMatchObject({ portalTokenHash: null });
      expect(await prisma.eventSponsorDeliverable.findUnique({ where: { id: otherDeliverable.id } })).toMatchObject({ title: "Other logo" });
    });
  });

  describe("contacts and portal links", () => {
    it("stores the email in lower case, refuses duplicates and holds the limit under concurrency", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      as(ownerId);
      expect(await addSponsorContact({ ...target(event), sponsorId: sponsor.id, name: "Ada", email: "Ada@Example.Test" })).toMatchObject({ ok: true });
      expect(await addSponsorContact({ ...target(event), sponsorId: sponsor.id, name: "Ada again", email: "ada@example.test" })).toEqual({ ok: false, error: "That email address is already a contact for this sponsor." });
      const results = await Promise.all(Array.from({ length: SPONSOR_CONTACTS_MAX + 2 }, (_, index) => addSponsorContact({ ...target(event), sponsorId: sponsor.id, name: `P${index}`, email: `p${index}@example.test` })));
      expect(results.filter((result) => result.ok)).toHaveLength(SPONSOR_CONTACTS_MAX - 1);
      expect(await prisma.eventSponsorContact.count({ where: { sponsorId: sponsor.id } })).toBe(SPONSOR_CONTACTS_MAX);
      expect((await prisma.eventSponsorContact.findFirst({ where: { sponsorId: sponsor.id, name: "Ada" } }))?.email).toBe("ada@example.test");
    });

    it("emails a 256-bit link stored only as its digest, replaces it on every invitation and turns it off", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const first = await invitedContact(event, sponsor.id);
      const stored = await prisma.eventSponsorContact.findUniqueOrThrow({ where: { id: first.contactId } });
      expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(stored.portalTokenHash).toBe(hashSponsorPortalToken(first.token));
      expect(stored.invitedAt).not.toBeNull();
      const audits = await prisma.auditEvent.findMany({ where: { organisationId: orgAId, action: "SPONSOR_PORTAL_INVITED", targetId: sponsor.id } });
      expect(audits).toHaveLength(1);
      expect(JSON.stringify(audits)).not.toContain(first.token);
      expect(JSON.stringify(audits)).not.toContain(first.email);
      expect(await loadSponsorPortalView(first.token, ORIGIN)).not.toBeNull();

      as(ownerId);
      expect(await inviteSponsorContact({ ...target(event), contactId: first.contactId })).toEqual({ ok: true, data: { reissued: true } });
      const second = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: SPONSOR_PORTAL_INVITE_KIND, payload: { path: ["contactId"], equals: first.contactId } }, orderBy: { createdAt: "desc" } });
      const secondToken = (second.payload as { token: string }).token;
      expect(secondToken).not.toBe(first.token);
      expect(await loadSponsorPortalView(first.token, ORIGIN)).toBeNull();
      expect(await loadSponsorPortalView(secondToken, ORIGIN)).not.toBeNull();

      expect(await revokeSponsorContactAccess({ ...target(event), contactId: first.contactId })).toEqual({ ok: true });
      expect(await loadSponsorPortalView(secondToken, ORIGIN)).toBeNull();
      const [row] = (await loadSponsorPortalData(event.id)).sponsors.find((item) => item.id === sponsor.id)!.contacts;
      expect(row).toMatchObject({ status: "access_off" });
      expect(Object.keys(row!)).not.toContain("portalTokenHash");
    });

    it("refuses invitations after the portal closes and stops old links working then", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const { contactId, token } = await invitedContact(event, sponsor.id);
      const afterClose = new Date(event.endDateTime.getTime() + (SPONSOR_PORTAL_DAYS_AFTER_EVENT + 1) * 86_400_000);
      expect(await loadSponsorPortalView(token, ORIGIN, afterClose)).toBeNull();
      expect(await inviteSponsorContactForUser(ownerId, { ...target(event), contactId }, afterClose)).toEqual({ ok: false, error: "The sponsor portal has closed for this event." });
    });

    it("delivers only the newest link, to the same address, and drops stale invitations", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const { contactId, token, email } = await invitedContact(event, sponsor.id);
      const options = { messageId: "<m@outbox.invalid>", organisationId: orgAId };
      expect(await deliverSponsorPortalMessage(SPONSOR_PORTAL_INVITE_KIND, { to: email, contactId, token }, options)).toBe("sent");
      expect(sent.invites[0]).toMatchObject({ to: email, recipientName: "Grace Contact", sponsorName: sponsor.name, portalPath: `/sponsor/${token}`, organisationId: orgAId });
      expect(await deliverSponsorPortalMessage(SPONSOR_PORTAL_INVITE_KIND, { to: "someone-else@example.test", contactId, token }, options)).toBe("dropped");
      as(ownerId);
      await inviteSponsorContact({ ...target(event), contactId });
      expect(await deliverSponsorPortalMessage(SPONSOR_PORTAL_INVITE_KIND, { to: email, contactId, token }, options)).toBe("dropped");
      expect(await deliverSponsorPortalMessage(SPONSOR_PORTAL_INVITE_KIND, { to: email, contactId, token: "nope" }, options)).toBe("invalid");
      await removeSponsorContact({ ...target(event), contactId });
      expect(await deliverSponsorPortalMessage(SPONSOR_PORTAL_INVITE_KIND, { to: email, contactId, token }, options)).toBe("dropped");
      expect(sent.invites).toHaveLength(1);
    });
  });

  describe("the portal page", () => {
    it("shows a contact only their own sponsor and the deliverables of its tier, and records the opening", async () => {
      const event = await makeEvent();
      const gold = await makeSponsor(event.id, SponsorTier.GOLD);
      const partner = await makeSponsor(event.id, SponsorTier.PARTNER);
      await prisma.eventSponsorDeliverable.createMany({
        data: [
          { eventId: event.id, title: "For everyone", sortOrder: 0 },
          { eventId: event.id, title: "Gold booth banner", tiers: [SponsorTier.GOLD], sortOrder: 1 },
        ],
      });
      const goldContact = await invitedContact(event, gold.id);
      const partnerContact = await invitedContact(event, partner.id);
      const now = new Date();
      const goldView = await loadSponsorPortalView(goldContact.token, ORIGIN, now);
      expect(goldView?.sponsor.name).toBe(gold.name);
      expect(goldView?.deliverables.map((item) => item.title)).toEqual(["For everyone", "Gold booth banner"]);
      expect(JSON.stringify(goldView)).not.toContain(partnerContact.email);
      expect(JSON.stringify(goldView)).not.toContain(partner.name);
      expect(JSON.stringify(goldView)).not.toContain(goldContact.email);
      const partnerView = await loadSponsorPortalView(partnerContact.token, ORIGIN, now);
      expect(partnerView?.deliverables.map((item) => item.title)).toEqual(["For everyone"]);
      expect((await prisma.eventSponsorContact.findUniqueOrThrow({ where: { id: goldContact.contactId } })).lastOpenedAt?.toISOString()).toBe(now.toISOString());
      expect((await loadSponsorPortalData(event.id)).sponsors.find((item) => item.id === gold.id)!.contacts[0]).toMatchObject({ status: "opened" });
      // The share kit appears only when it can be served.
      expect(goldView?.shareKit?.link).toBe(`${ORIGIN}/${orgASlug}/${event.slug}?utm_source=sponsor&utm_medium=social&utm_campaign=sn-${gold.id}`);
      const draft = await makeSponsor(event.id, SponsorTier.GOLD, ContentVisibility.DRAFT);
      const draftContact = await invitedContact(event, draft.id);
      expect((await loadSponsorPortalView(draftContact.token, ORIGIN))?.shareKit).toBeNull();
    });
  });

  describe("profile changes", () => {
    it("wait for approval, replace each other, and are applied once by concurrent organisers", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const { token } = await invitedContact(event, sponsor.id);
      expect(await submitSponsorProfile(form({ token, description: "Original text", websiteUrl: "https://acme.example.test" }))).toMatchObject({ ok: false, error: "Nothing has changed from the profile on the event page." });
      expect(await submitSponsorProfile(form({ token, description: "First", websiteUrl: "javascript:alert(1)" }))).toMatchObject({ ok: false });
      expect(await submitSponsorProfile(form({ token, description: "First draft", websiteUrl: "https://acme.example.test" }))).toEqual({ ok: true });
      const firstId = (await prisma.eventSponsorRevision.findFirstOrThrow({ where: { sponsorId: sponsor.id, status: "PENDING" } })).id;
      expect(await submitSponsorProfile(form({ token, description: "We build friendly robots.", websiteUrl: "https://robots.example.test" }))).toEqual({ ok: true });
      const pending = await prisma.eventSponsorRevision.findMany({ where: { sponsorId: sponsor.id, status: "PENDING" } });
      expect(pending).toHaveLength(1);
      expect(pending[0]!.id).not.toBe(firstId);
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).description).toBe("Original text");

      as(ownerId);
      // The replaced change can no longer be approved unseen.
      expect(await reviewSponsorRevision({ ...target(event), revisionId: firstId, decision: "approve" })).toMatchObject({ ok: false });
      const results = await Promise.all([ownerId, adminId].map((userId) => import("@/lib/core/sponsorPortal").then((core) => core.reviewSponsorRevisionForUser(userId, { ...target(event), revisionId: pending[0]!.id, decision: "approve" }))));
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).toMatchObject({ description: "We build friendly robots.", websiteUrl: "https://robots.example.test" });
      expect(await prisma.auditEvent.count({ where: { action: "SPONSOR_PROFILE_CHANGE_APPROVED", targetId: sponsor.id } })).toBe(1);
      expect((await loadSponsorPortalView(token, ORIGIN))?.lastDecision).toMatchObject({ status: "APPROVED" });
    });

    it("keeps a new logo private to the change until approval, then publishes it and deletes the old one", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const { token } = await invitedContact(event, sponsor.id);
      const png = await pngBytes();
      expect(await submitSponsorProfile(form({ token, description: "Original text", websiteUrl: "https://acme.example.test", logo: new File([new Uint8Array(png)], "logo.png", { type: "image/png" }) }))).toEqual({ ok: true });
      const revision = await prisma.eventSponsorRevision.findFirstOrThrow({ where: { sponsorId: sponsor.id, status: "PENDING" } });
      expect(revision.logoUrl).toMatch(new RegExp(`/api/uploads/organisations/${orgAId}/event-sponsors/[0-9a-f-]+\\.webp$`));
      const newKey = revision.logoUrl!.slice(revision.logoUrl!.indexOf("organisations/"));
      expect(await prisma.asset.findUnique({ where: { key: newKey } })).toMatchObject({ contentType: "image/webp", organisationId: orgAId });
      // A second logo replaces the first; the first file is deleted.
      expect(await submitSponsorProfile(form({ token, description: "Original text", websiteUrl: "https://acme.example.test", logo: new File([new Uint8Array(png)], "logo2.png", { type: "image/png" }) }))).toEqual({ ok: true });
      expect(await prisma.asset.findUnique({ where: { key: newKey } })).toBeNull();
      const latest = await prisma.eventSponsorRevision.findFirstOrThrow({ where: { sponsorId: sponsor.id, status: "PENDING" } });
      as(ownerId);
      expect(await reviewSponsorRevision({ ...target(event), revisionId: latest.id, decision: "approve" })).toEqual({ ok: true });
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).logoUrl).toBe(latest.logoUrl);
      expect((await prisma.eventSponsorRevision.findUniqueOrThrow({ where: { id: latest.id } })).logoUrl).toBeNull();
    });

    it("shows a declined change's note to the sponsor and discards its logo", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const { token } = await invitedContact(event, sponsor.id);
      const png = await pngBytes();
      await submitSponsorProfile(form({ token, description: "Shouty TEXT", websiteUrl: "", logo: new File([new Uint8Array(png)], "l.png") }));
      const revision = await prisma.eventSponsorRevision.findFirstOrThrow({ where: { sponsorId: sponsor.id, status: "PENDING" } });
      const key = revision.logoUrl!.slice(revision.logoUrl!.indexOf("organisations/"));
      as(sponsorManagerId);
      expect(await reviewSponsorRevision({ ...target(event), revisionId: revision.id, decision: "decline", note: "Please keep it calm." })).toMatchObject({ ok: false });
      await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: sponsorManagerId, permissions: [EventPermission.MANAGE_SPONSORS] } });
      expect(await reviewSponsorRevision({ ...target(event), revisionId: revision.id, decision: "decline", note: "Please keep it calm." })).toEqual({ ok: true });
      expect((await loadSponsorPortalView(token, ORIGIN))?.lastDecision).toMatchObject({ status: "REJECTED", note: "Please keep it calm." });
      expect(await prisma.asset.findUnique({ where: { key } })).toBeNull();
      expect((await prisma.eventSponsor.findUniqueOrThrow({ where: { id: sponsor.id } })).description).toBe("Original text");
    });
  });

  describe("deliverables", () => {
    it("are an organiser checklist that sponsors answer with a note or a checked file", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id, SponsorTier.SILVER);
      as(ownerId);
      const saved = await saveSponsorDeliverable({ ...target(event), title: "Banner logo, vector", dueOn: "2031-01-10", requiresFile: true, tiers: ["SILVER"] });
      expect(saved.ok).toBe(true);
      const deliverableId = (saved as { data: { id: string } }).data.id;
      expect(await prisma.eventSponsorDeliverable.findUniqueOrThrow({ where: { id: deliverableId } })).toMatchObject({ dueOn: new Date("2031-01-10T00:00:00.000Z"), tiers: ["SILVER"], requiresFile: true });
      const { token, contactId } = await invitedContact(event, sponsor.id);

      expect(await submitSponsorDeliverable(form({ token, deliverableId, note: "Coming soon" }))).toEqual({ ok: false, error: "Attach the file for this item." });
      const disguised = new File([new TextEncoder().encode("<html><script>alert(1)</script></html>")], "logo.png", { type: "image/png" });
      expect(await submitSponsorDeliverable(form({ token, deliverableId, file: disguised }))).toMatchObject({ ok: false, error: expect.stringContaining("Send a PDF") });
      const tooBig = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.pdf");
      expect(await submitSponsorDeliverable(form({ token, deliverableId, file: tooBig }))).toEqual({ ok: false, error: "Files must be 5 MB or smaller." });

      const pdf = new File([new TextEncoder().encode("%PDF-1.7\n1 0 obj\n")], "../Banner <final>.pdf", { type: "text/html" });
      expect(await submitSponsorDeliverable(form({ token, deliverableId, note: "Here it is", file: pdf }))).toEqual({ ok: true });
      const submission = await prisma.eventSponsorDeliverableSubmission.findUniqueOrThrow({ where: { deliverableId_sponsorId: { deliverableId, sponsorId: sponsor.id } } });
      expect(submission).toMatchObject({ status: "SUBMITTED", note: "Here it is", fileName: "Banner final.pdf", fileType: "application/pdf", submittedByContactId: contactId });
      expect(submission.fileKey).toMatch(new RegExp(`^organisations/${orgAId}/sponsor-files/[0-9a-f-]{36}$`));
      expect(await prisma.asset.findUnique({ where: { key: submission.fileKey! } })).toMatchObject({ contentType: "application/pdf", organisationId: orgAId });

      // Organisers download it; nobody else does.
      const download = await loadSponsorFileForUser(ownerId, event.id, submission.id);
      expect(download).toMatchObject({ contentType: "application/pdf", fileName: "Banner final.pdf" });
      expect(new TextDecoder().decode(download!.body)).toContain("%PDF-1.7");
      for (const userId of [memberId, editorId, ownerBId, null]) expect(await loadSponsorFileForUser(userId, event.id, submission.id), String(userId)).toBeNull();
      const otherEvent = await makeEvent();
      expect(await loadSponsorFileForUser(ownerId, otherEvent.id, submission.id)).toBeNull();

      // Ask for changes; the sponsor sees the note; a new file replaces the old one.
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId, sponsorId: sponsor.id, decision: "request_changes", note: "Please send an SVG", seenSubmittedAt: submission.submittedAt!.toISOString() })).toEqual({ ok: true });
      expect((await loadSponsorPortalView(token, ORIGIN))?.deliverables[0]).toMatchObject({ state: "changes_requested", reviewNote: "Please send an SVG" });
      const svg = new File([new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')], "logo.svg");
      expect(await submitSponsorDeliverable(form({ token, deliverableId, file: svg }))).toEqual({ ok: true });
      const replaced = await prisma.eventSponsorDeliverableSubmission.findUniqueOrThrow({ where: { id: submission.id } });
      expect(replaced).toMatchObject({ status: "SUBMITTED", fileType: "image/svg+xml", reviewNote: "", reviewedAt: null });
      expect(await prisma.asset.findUnique({ where: { key: submission.fileKey! } })).toBeNull();

      // A review of what the page showed before the new file is refused.
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId, sponsorId: sponsor.id, decision: "accept", seenSubmittedAt: submission.submittedAt!.toISOString() })).toEqual({ ok: false, error: "The sponsor sent something new for this deliverable. Review it first." });
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId, sponsorId: sponsor.id, decision: "accept" })).toMatchObject({ ok: false });
      expect((await prisma.eventSponsorDeliverableSubmission.findUniqueOrThrow({ where: { id: submission.id } })).status).toBe("SUBMITTED");
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId, sponsorId: sponsor.id, decision: "accept", seenSubmittedAt: replaced.submittedAt!.toISOString() })).toEqual({ ok: true });
      expect((await loadSponsorPortalData(event.id)).sponsors[0]!.progress[0]).toMatchObject({ state: "accepted", submissionId: submission.id });
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId, sponsorId: sponsor.id, decision: "reopen" })).toEqual({ ok: true });
      expect((await prisma.eventSponsorDeliverableSubmission.findUniqueOrThrow({ where: { id: submission.id } })).status).toBe("SUBMITTED");

      // Deleting the deliverable deletes every sponsor's file for it.
      expect(await deleteSponsorDeliverable({ ...target(event), deliverableId })).toEqual({ ok: true });
      expect(await prisma.eventSponsorDeliverableSubmission.findUnique({ where: { id: submission.id } })).toBeNull();
      expect(await prisma.asset.findUnique({ where: { key: replaced.fileKey! } })).toBeNull();
    });

    it("keep to the sponsor's tier and let organisers mark an item done without a submission", async () => {
      const event = await makeEvent();
      const partner = await makeSponsor(event.id, SponsorTier.PARTNER);
      const goldOnly = await prisma.eventSponsorDeliverable.create({ data: { eventId: event.id, title: "Gold booth", tiers: [SponsorTier.GOLD] } });
      const everyone = await prisma.eventSponsorDeliverable.create({ data: { eventId: event.id, title: "Logo" } });
      const { token } = await invitedContact(event, partner.id);
      expect(await submitSponsorDeliverable(form({ token, deliverableId: goldOnly.id, note: "x" }))).toEqual({ ok: false, error: "That item is no longer on your checklist." });
      as(ownerId);
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId: goldOnly.id, sponsorId: partner.id, decision: "accept", seenSubmittedAt: null })).toMatchObject({ ok: false });
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId: everyone.id, sponsorId: partner.id, decision: "request_changes", seenSubmittedAt: null })).toEqual({ ok: false, error: "The sponsor has not sent anything for this deliverable yet." });
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId: everyone.id, sponsorId: partner.id, decision: "accept", note: "Received by email", seenSubmittedAt: null })).toEqual({ ok: true });
      expect((await loadSponsorPortalView(token, ORIGIN))?.deliverables[0]).toMatchObject({ state: "accepted", reviewNote: "Received by email" });
      expect(await reviewSponsorDeliverable({ ...target(event), deliverableId: everyone.id, sponsorId: partner.id, decision: "reopen" })).toEqual({ ok: true });
      expect(await prisma.eventSponsorDeliverableSubmission.count({ where: { deliverableId: everyone.id } })).toBe(0);
    });

    it("keeps one submission and one stored file when a contact sends the same item twice at once", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const deliverable = await prisma.eventSponsorDeliverable.create({ data: { eventId: event.id, title: "Logo", requiresFile: true } });
      const { token } = await invitedContact(event, sponsor.id);
      const pdf = (name: string) => new File([new TextEncoder().encode(`%PDF-1.7\n% ${name}\n`)], `${name}.pdf`);
      const sponsorFiles = { key: { startsWith: `organisations/${orgAId}/sponsor-files/` } };
      const filesBefore = await prisma.asset.count({ where: sponsorFiles });
      const results = await Promise.all(["first", "second", "third"].map((name) => submitSponsorDeliverable(form({ token, deliverableId: deliverable.id, file: pdf(name) }))));
      expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
      const submissions = await prisma.eventSponsorDeliverableSubmission.findMany({ where: { deliverableId: deliverable.id } });
      expect(submissions).toHaveLength(1);
      expect(await prisma.asset.findUnique({ where: { key: submissions[0]!.fileKey! } })).not.toBeNull();
      // Each replaced file was released, so only the kept one is new.
      expect(await prisma.asset.count({ where: sponsorFiles })).toBe(filesBefore + 1);
    });

    it("holds the per-event limit and refuses another organisation's checklist", async () => {
      const event = await makeEvent();
      as(ownerId);
      await prisma.eventSponsorDeliverable.createMany({ data: Array.from({ length: 29 }, (_, index) => ({ eventId: event.id, title: `Item ${index}`, sortOrder: index })) });
      const results = await Promise.all([1, 2, 3].map((index) => saveSponsorDeliverable({ ...target(event), title: `Extra ${index}` })));
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(await prisma.eventSponsorDeliverable.count({ where: { eventId: event.id } })).toBe(30);
      const eventB = await makeEvent({ organisationId: orgBId });
      expect(await saveSponsorDeliverable({ ...target(eventB), title: "Cross" })).toMatchObject({ ok: false });
      expect(await saveSponsorDeliverable({ ...target(eventB, orgBSlug), title: "Cross" })).toMatchObject({ ok: false });
    });
  });

  describe("share kit emails", () => {
    it("are queued per contact only when the kit can be served, and dropped if it no longer can", async () => {
      const off = await makeEvent({ kits: false });
      const offSponsor = await makeSponsor(off.id);
      await invitedContact(off, offSponsor.id);
      as(ownerId);
      expect(await emailSponsorShareKit({ ...target(off), sponsorId: offSponsor.id })).toMatchObject({ ok: false, error: expect.stringContaining("share kit is not available") });

      const event = await makeEvent();
      const lonely = await makeSponsor(event.id);
      expect(await emailSponsorShareKit({ ...target(event), sponsorId: lonely.id })).toEqual({ ok: false, error: "Add a contact for this sponsor first." });
      const sponsor = await makeSponsor(event.id);
      const a = await invitedContact(event, sponsor.id);
      const b = await invitedContact(event, sponsor.id);
      as(ownerId);
      expect(await emailSponsorShareKit({ ...target(event), sponsorId: sponsor.id })).toEqual({ ok: true, data: { queued: 2 } });
      const messages = await prisma.outboxMessage.findMany({ where: { kind: SPONSOR_SHARE_KIT_KIND, payload: { path: ["sponsorId"], equals: sponsor.id } } });
      expect(messages.map((message) => (message.payload as { to: string }).to).sort()).toEqual([a.email, b.email].sort());
      expect(messages.every((message) => message.organisationId === orgAId)).toBe(true);
      expect(JSON.stringify(messages)).not.toMatch(/token/);

      const options = { messageId: "<k@outbox.invalid>", organisationId: orgAId };
      expect(await deliverSponsorPortalMessage(SPONSOR_SHARE_KIT_KIND, { to: a.email, contactId: a.contactId, sponsorId: sponsor.id }, options)).toBe("sent");
      expect(sent.kits[0]).toMatchObject({ to: a.email, sponsorName: sponsor.name, kitLink: expect.stringContaining(`utm_campaign=sn-${sponsor.id}`) });
      expect((sent.kits[0] as { images: { square: string } }).images.square).toContain(`/api/share-kit/sponsor/${sponsor.id}?format=square&download=1`);
      await removeSponsorContact({ ...target(event), contactId: b.contactId });
      expect(await deliverSponsorPortalMessage(SPONSOR_SHARE_KIT_KIND, { to: b.email, contactId: b.contactId, sponsorId: sponsor.id }, options)).toBe("dropped");
      await prisma.eventSponsor.update({ where: { id: sponsor.id }, data: { visibility: ContentVisibility.HIDDEN } });
      expect(await deliverSponsorPortalMessage(SPONSOR_SHARE_KIT_KIND, { to: a.email, contactId: a.contactId, sponsorId: sponsor.id }, options)).toBe("dropped");
    });
  });

  describe("data integrity", () => {
    it("cascades with the sponsor, keeps reviewed changes when the reviewer's account goes, and enforces the CHECKs", async () => {
      const event = await makeEvent();
      const sponsor = await makeSponsor(event.id);
      const reviewer = await prisma.user.create({ data: { email: `reviewer-${suffix}@example.test` } });
      userIds.push(reviewer.id);
      const contact = await prisma.eventSponsorContact.create({ data: { sponsorId: sponsor.id, name: "C", email: `c-${suffix}@example.test` } });
      const revision = await prisma.eventSponsorRevision.create({ data: { sponsorId: sponsor.id, status: "APPROVED", reviewedAt: new Date(), reviewedByUserId: reviewer.id, submittedByContactId: contact.id } });
      await prisma.user.delete({ where: { id: reviewer.id } });
      expect((await prisma.eventSponsorRevision.findUniqueOrThrow({ where: { id: revision.id } })).reviewedByUserId).toBeNull();

      const violates = (promise: Promise<unknown>) => expect(promise).rejects.toThrow();
      await violates(prisma.eventSponsorContact.create({ data: { sponsorId: sponsor.id, name: "U", email: "Upper@Example.test" } }));
      await violates(prisma.eventSponsorContact.update({ where: { id: contact.id }, data: { portalTokenHash: "raw-token-not-a-digest" } }));
      await violates(prisma.eventSponsorRevision.create({ data: { sponsorId: sponsor.id, status: "APPROVED" } }));
      await prisma.eventSponsorRevision.create({ data: { sponsorId: sponsor.id } });
      await expect(prisma.eventSponsorRevision.create({ data: { sponsorId: sponsor.id } })).rejects.toThrow(Prisma.PrismaClientKnownRequestError);
      const deliverable = await prisma.eventSponsorDeliverable.create({ data: { eventId: event.id, title: "D" } });
      await violates(prisma.eventSponsorDeliverableSubmission.create({ data: { deliverableId: deliverable.id, sponsorId: sponsor.id, status: "SUBMITTED", fileKey: "organisations/x/sponsor-files/y" } }));

      await prisma.eventSponsor.delete({ where: { id: sponsor.id } });
      expect(await prisma.eventSponsorContact.count({ where: { sponsorId: sponsor.id } })).toBe(0);
      expect(await prisma.eventSponsorRevision.count({ where: { sponsorId: sponsor.id } })).toBe(0);
    });

    it("keeps the web-only grant out of the mobile API without breaking it", async () => {
      const event = await makeEvent();
      const solo = await prisma.user.create({ data: { name: "Sponsor only", email: `sponsor-only-${suffix}@example.test`, emailVerified: new Date() } });
      userIds.push(solo.id);
      await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: solo.id, permissions: [EventPermission.MANAGE_SPONSORS] } });
      const me = await loadMe(solo.id, ORIGIN);
      expect(me.collaborations).toEqual([]);
      expect(await listOrgEvents(solo.id, orgASlug, "all", ORIGIN)).toBeNull();
      await prisma.eventCollaborator.updateMany({ where: { eventId: event.id, userId: solo.id }, data: { permissions: [EventPermission.MANAGE_SPONSORS, EventPermission.CHECK_IN] } });
      expect((await loadMe(solo.id, ORIGIN)).collaborations).toEqual([expect.objectContaining({ eventId: event.id, permissions: [EventPermission.CHECK_IN] })]);
    });

    it("counts organisations that invited a sponsor contact on the Adoption page", async () => {
      const row = (await loadFeatureAdoption()).features.find((feature) => feature.key === "sponsorPortal");
      expect(row).toMatchObject({ label: "Sponsor portal", group: "Organising" });
      expect(row!.organisations).toBeGreaterThanOrEqual(1);
    });
  });
});
