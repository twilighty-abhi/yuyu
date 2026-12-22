import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPermission } from "@prisma/client";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => true }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { removeMember, updateMemberRole } from "@/app/actions/membership";
import { leaveOrganisation } from "@/app/actions/account-organisations";
import { acceptEventCollaboratorInviteToken, acceptOrganisationInviteToken } from "@/lib/inviteAcceptance";
import { createEventCollaboratorToken, hashEventCollaboratorToken } from "@/lib/eventCollaboratorToken";
import { hashOrganisationInviteToken, organisationInviteTokenPlaceholder } from "@/lib/organisationInviteToken";
import { canAccessEvent, canManageRegistrationsFor, canViewEventDashboard } from "@/lib/eventAccess";

/*
 * Access that must end when someone leaves the organisation's staff (audit
 * 2026-12, Y-20 part a and Y-48; owner decision D4: removal ends co-organiser
 * access).
 *
 * - Invite links and co-organiser invites an admin created stop working when
 *   that admin is removed or demoted (lib/memberInviteCleanup.ts).
 * - Removing a member, or a member leaving, deletes their co-organiser grants
 *   on the organisation's events, so the dashboard, guest list and check-in
 *   are closed to them afterwards.
 */

const suffix = randomUUID().replace(/-/g, "");
let organisationId = "";
let orgSlug = "";
let ownerId = "";
let adminId = "";
let altId = "";
let memberId = "";
let eventId = "";
const altEmail = `ws7-removal-alt-${suffix}@example.test`;

describe.sequential("access ends with removal from the organisation", () => {
  beforeAll(async () => {
    const [owner, admin, alt, member, organisation] = await Promise.all([
      prisma.user.create({ data: { name: "Removal owner", email: `ws7-removal-l1-owner-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Removal admin", email: `ws7-removal-l1-admin-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Removal second account", email: altEmail, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Removal volunteer", email: `ws7-removal-l1-member-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.organisation.create({ data: { name: "Removal L1 org", slug: `ws7-removal-l1-${suffix}` } }),
    ]);
    ownerId = owner.id;
    adminId = admin.id;
    altId = alt.id;
    memberId = member.id;
    organisationId = organisation.id;
    orgSlug = organisation.slug;
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId, role: "OWNER" },
        { userId: adminId, organisationId, role: "ADMIN" },
        { userId: memberId, organisationId, role: "MEMBER" },
      ],
    });
    const event = await prisma.event.create({
      data: { organisationId, title: "Removal L1 event", slug: `ws7-removal-l1-event-${suffix}`, startDateTime: new Date("2031-01-01T10:00:00.000Z"), endDateTime: new Date("2031-01-01T11:00:00.000Z"), timezone: "UTC" },
    });
    eventId = event.id;
  });

  afterAll(async () => {
    identity.id = "";
    if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, adminId, altId, memberId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("a removed admin cannot re-join with an invite link they created, nor activate a co-organiser invite they created", async () => {
    const orgToken = `removal_${suffix}_org_invite_token`;
    await prisma.organisationInvite.create({ data: { organisationId, tokenHash: hashOrganisationInviteToken(orgToken), token: organisationInviteTokenPlaceholder(), role: "MEMBER", createdByUserId: adminId, expiresAt: new Date(Date.now() + 7 * 86_400_000) } });
    const collaboratorToken = createEventCollaboratorToken();
    await prisma.eventCollaboratorInvite.create({
      data: { eventId, email: altEmail, tokenHash: hashEventCollaboratorToken(collaboratorToken), permissions: [EventPermission.MANAGE_REGISTRATIONS], createdByUserId: adminId, expiresAt: new Date(Date.now() + 7 * 86_400_000) },
    });

    identity.id = ownerId;
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: adminId })).resolves.toEqual({ ok: true });

    const rejoin = await acceptOrganisationInviteToken(orgToken, adminId);
    expect(rejoin.ok).toBe(false);
    const grant = await acceptEventCollaboratorInviteToken(collaboratorToken, { id: altId, email: altEmail });
    expect(grant.ok).toBe(false);
    await expect(canManageRegistrationsFor({ userId: altId, organisationId, eventId })).resolves.toBe(false);
  });

  it("demoting an admin to member also retires the invites they created", async () => {
    // Fresh admin for this case.
    const second = await prisma.user.create({ data: { name: "Removal admin 2", email: `ws7-removal-l1-admin2-${suffix}@example.test`, emailVerified: new Date() } });
    try {
      await prisma.membership.create({ data: { userId: second.id, organisationId, role: "ADMIN" } });
      const token = `removal_${suffix}_org_invite_token_2`;
      await prisma.organisationInvite.create({ data: { organisationId, tokenHash: hashOrganisationInviteToken(token), token: organisationInviteTokenPlaceholder(), role: "MEMBER", createdByUserId: second.id, expiresAt: new Date(Date.now() + 7 * 86_400_000) } });
      identity.id = ownerId;
      await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: second.id, role: "MEMBER" })).resolves.toEqual({ ok: true });
      await expect(prisma.organisationInvite.count({ where: { organisationId, createdByUserId: second.id, usedAt: null } })).resolves.toBe(0);
    } finally {
      await prisma.organisationInvite.deleteMany({ where: { createdByUserId: second.id } });
      await prisma.membership.deleteMany({ where: { userId: second.id } });
      await prisma.user.delete({ where: { id: second.id } });
    }
  });

  it("removing a member removes their co-organiser grants in the organisation (no dashboard, no guest list afterwards)", async () => {
    await prisma.eventCollaborator.create({ data: { eventId, userId: memberId, permissions: [EventPermission.MANAGE_REGISTRATIONS, EventPermission.CHECK_IN] } });
    await expect(canManageRegistrationsFor({ userId: memberId, organisationId, eventId })).resolves.toBe(true);

    identity.id = ownerId;
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: memberId })).resolves.toEqual({ ok: true });
    await expect(prisma.membership.count({ where: { organisationId, userId: memberId } })).resolves.toBe(0);

    await expect(canViewEventDashboard({ userId: memberId, organisationId, eventId })).resolves.toBe(false);
    await expect(canManageRegistrationsFor({ userId: memberId, organisationId, eventId })).resolves.toBe(false);
    await expect(canAccessEvent({ userId: memberId, organisationId, eventId, permission: EventPermission.CHECK_IN })).resolves.toBe(false);
  });
  it("a member who leaves loses their co-organiser grants there too, and the audit counts them", async () => {
    const leaver = await prisma.user.create({ data: { name: "Removal leaver", email: `ws7-removal-leaver-${suffix}@example.test`, emailVerified: new Date() } });
    try {
      await prisma.membership.create({ data: { userId: leaver.id, organisationId, role: "MEMBER" } });
      await prisma.eventCollaborator.create({ data: { eventId, userId: leaver.id, permissions: [EventPermission.CHECK_IN] } });
      identity.id = leaver.id;
      await expect(leaveOrganisation({ organisationSlug: orgSlug })).resolves.toEqual({ ok: true });
      await expect(canAccessEvent({ userId: leaver.id, organisationId, eventId, permission: EventPermission.CHECK_IN })).resolves.toBe(false);
      await expect(prisma.eventCollaborator.count({ where: { userId: leaver.id } })).resolves.toBe(0);
      const audit = await prisma.auditEvent.findFirst({ where: { organisationId, action: "ORGANISATION_MEMBER_LEFT", actorUserId: leaver.id }, select: { metadata: true } });
      expect(audit?.metadata).toMatchObject({ coOrganiserGrantsRemoved: 1 });
    } finally {
      await prisma.auditEvent.deleteMany({ where: { actorUserId: leaver.id } });
      await prisma.user.delete({ where: { id: leaver.id } });
    }
  });

  it("a pending co-organiser invite to a removed member's email stops working", async () => {
    const helper = await prisma.user.create({ data: { name: "Removal helper", email: `ws7-removal-helper-${suffix}@example.test`, emailVerified: new Date() } });
    try {
      await prisma.membership.create({ data: { userId: helper.id, organisationId, role: "MEMBER" } });
      const token = createEventCollaboratorToken();
      await prisma.eventCollaboratorInvite.create({
        data: { eventId, email: helper.email!, tokenHash: hashEventCollaboratorToken(token), permissions: [EventPermission.CHECK_IN], createdByUserId: ownerId, expiresAt: new Date(Date.now() + 7 * 86_400_000) },
      });
      identity.id = ownerId;
      await expect(removeMember({ organisationSlug: orgSlug, targetUserId: helper.id })).resolves.toEqual({ ok: true });
      await expect(acceptEventCollaboratorInviteToken(token, { id: helper.id, email: helper.email! })).resolves.toEqual({ ok: false, reason: "unavailable" });
    } finally {
      await prisma.user.delete({ where: { id: helper.id } });
    }
  });
});
