import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPermission } from "@prisma/client";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => true }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { removeMember, updateMemberRole } from "@/app/actions/membership";
import { leaveOrganisation } from "@/app/actions/account-organisations";
import { acceptEventCollaboratorInviteToken, acceptOrganisationInviteToken } from "@/lib/inviteAcceptance";
import { hashOrganisationInviteToken, organisationInviteTokenPlaceholder } from "@/lib/organisationInviteToken";
import { createEventCollaboratorToken, hashEventCollaboratorToken } from "@/lib/eventCollaboratorToken";

/*
 * Unused invites stop working when the admin who created them is removed,
 * demoted to member, or leaves (lib/memberInviteCleanup.ts). Invites created
 * by other admins and invites already accepted are untouched.
 */

const suffix = randomUUID().replace(/-/g, "");
const WEEK = 7 * 86_400_000;
let organisationId: string;
let orgSlug: string;
let ownerId: string;
let altId: string;
let eventId: string;
const altEmail = `invite-cleanup-alt-${suffix}@example.test`;
const userIds: string[] = [];
let counter = 0;

async function admin() {
  counter += 1;
  const user = await prisma.user.create({ data: { name: `Admin ${counter}`, email: `invite-cleanup-admin-${counter}-${suffix}@example.test`, emailVerified: new Date() } });
  userIds.push(user.id);
  await prisma.membership.create({ data: { userId: user.id, organisationId, role: "ADMIN" } });
  return user.id;
}

/** One organisation invite link and one co-organiser invite (to `altEmail`) created by `creatorId`. */
async function invitesBy(creatorId: string) {
  counter += 1;
  const orgToken = `cleanup_${suffix}_${counter}_org_invite`;
  await prisma.organisationInvite.create({ data: { organisationId, tokenHash: hashOrganisationInviteToken(orgToken), token: organisationInviteTokenPlaceholder(), role: "MEMBER", createdByUserId: creatorId, expiresAt: new Date(Date.now() + WEEK) } });
  const collaboratorToken = createEventCollaboratorToken();
  await prisma.eventCollaboratorInvite.create({
    data: { eventId, email: altEmail, tokenHash: hashEventCollaboratorToken(collaboratorToken), permissions: [EventPermission.MANAGE_REGISTRATIONS], createdByUserId: creatorId, expiresAt: new Date(Date.now() + WEEK) },
  });
  return { orgToken, collaboratorToken };
}

async function expectDead(tokens: { orgToken: string; collaboratorToken: string }, joinerId: string) {
  expect(await acceptOrganisationInviteToken(tokens.orgToken, joinerId)).toEqual({ ok: false, reason: "unavailable" });
  expect(await acceptEventCollaboratorInviteToken(tokens.collaboratorToken, { id: altId, email: altEmail })).toEqual({ ok: false, reason: "unavailable" });
  await expect(prisma.eventCollaborator.count({ where: { eventId, userId: altId } })).resolves.toBe(0);
}

describe.sequential("invites stop working with the admin who created them", () => {
  beforeAll(async () => {
    const [owner, alt, organisation] = await Promise.all([
      prisma.user.create({ data: { name: "Cleanup owner", email: `invite-cleanup-owner-${suffix}@example.test`, emailVerified: new Date() } }),
      prisma.user.create({ data: { name: "Second account", email: altEmail, emailVerified: new Date() } }),
      prisma.organisation.create({ data: { name: "Invite cleanup org", slug: `invite-cleanup-${suffix}` } }),
    ]);
    ownerId = owner.id;
    altId = alt.id;
    userIds.push(ownerId, altId);
    organisationId = organisation.id;
    orgSlug = organisation.slug;
    await prisma.membership.create({ data: { userId: ownerId, organisationId, role: "OWNER" } });
    const event = await prisma.event.create({
      data: { organisationId, title: "Invite cleanup event", slug: `invite-cleanup-event-${suffix}`, startDateTime: new Date("2031-01-01T10:00:00.000Z"), endDateTime: new Date("2031-01-01T11:00:00.000Z"), timezone: "UTC" },
    });
    eventId = event.id;
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  it("removing an admin revokes their unused invites and keeps other people's", async () => {
    const removedId = await admin();
    const theirs = await invitesBy(removedId);
    const ownersInvites = await invitesBy(ownerId);

    identity.id = ownerId;
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: removedId })).resolves.toEqual({ ok: true });
    await expectDead(theirs, removedId);
    await expect(prisma.membership.count({ where: { organisationId, userId: removedId } })).resolves.toBe(0);

    // The owner's own invites still work.
    expect((await acceptOrganisationInviteToken(ownersInvites.orgToken, removedId)).ok).toBe(true);
    expect((await acceptEventCollaboratorInviteToken(ownersInvites.collaboratorToken, { id: altId, email: altEmail })).ok).toBe(true);
    await prisma.eventCollaborator.deleteMany({ where: { eventId, userId: altId } });
    const audit = await prisma.auditEvent.findFirst({ where: { organisationId, action: "MEMBER_REMOVED" }, orderBy: { createdAt: "desc" }, select: { metadata: true } });
    expect(audit?.metadata).toMatchObject({ invitesRevoked: 2 });
  });

  it("demoting an admin to member revokes their unused invites; keeping them an admin does not", async () => {
    const demotedId = await admin();
    const theirs = await invitesBy(demotedId);
    identity.id = ownerId;
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: demotedId, role: "ADMIN" })).resolves.toEqual({ ok: true });
    await expect(prisma.organisationInvite.count({ where: { organisationId, createdByUserId: demotedId, usedAt: null } })).resolves.toBe(1);
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: demotedId, role: "MEMBER" })).resolves.toEqual({ ok: true });
    await expectDead(theirs, altId);
  });

  it("an admin who leaves takes their unused invites with them", async () => {
    const leaverId = await admin();
    const theirs = await invitesBy(leaverId);
    identity.id = leaverId;
    await expect(leaveOrganisation({ organisationSlug: orgSlug })).resolves.toEqual({ ok: true });
    await expectDead(theirs, leaverId);
  });
});
