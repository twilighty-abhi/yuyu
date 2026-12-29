/*
 * A co-organiser's unused invites must not outlive revocation or a change of
 * their grants (audit 2026-12, Y-20 part b): revoke and update retire the
 * unused invites for that email and event, a newer invite replaces older
 * ones, and acceptance refuses an invite older than the grant's last change.
 */
import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let currentUserId: string | null = null;
vi.mock("@/lib/auth", () => ({ auth: async () => (currentUserId ? { user: { id: currentUserId } } : null) }));
const reauth = vi.hoisted(() => ({ recent: true }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => reauth.recent }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));

import { prisma } from "@/lib/db";
import { createEventCollaboratorInvite, revokeEventCollaborator, updateEventCollaboratorPermissions } from "@/app/actions/event-collaborators";
import { acceptEventCollaboratorInviteToken } from "@/lib/inviteAcceptance";
import { createEventCollaboratorToken, hashEventCollaboratorToken } from "@/lib/eventCollaboratorToken";
import { canManageRegistrationsFor } from "@/lib/eventAccess";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `ws7-collab-${suffix}`;
let organisationId = "";
let adminId = "";
let eventId = "";

async function makeUser(label: string) {
  return prisma.user.create({ data: { email: `ws7-collab-${label}-${suffix}@example.test`, name: `Collab ${label}`, emailVerified: new Date() } });
}

async function invite(email: string, permissions: EventPermission[]) {
  const token = createEventCollaboratorToken();
  await prisma.eventCollaboratorInvite.create({ data: { eventId, email, tokenHash: hashEventCollaboratorToken(token), permissions, createdByUserId: adminId, expiresAt: new Date(Date.now() + 7 * 86_400_000) } });
  return token;
}

beforeAll(async () => {
  const admin = await makeUser("admin");
  adminId = admin.id;
  const org = await prisma.organisation.create({ data: { name: `Collab ${suffix}`, slug: orgSlug } });
  organisationId = org.id;
  await prisma.membership.create({ data: { userId: adminId, organisationId, role: MembershipRole.OWNER } });
  const event = await prisma.event.create({ data: { organisationId, title: "Collab", slug: `ws7-collab-${suffix}`, startDateTime: new Date("2035-01-01T10:00:00Z"), endDateTime: new Date("2035-01-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC } });
  eventId = event.id;
});

afterAll(async () => {
  await prisma.outboxMessage.deleteMany({ where: { kind: "collaborator-invite", payload: { path: ["to"], string_contains: suffix } } });
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("revoking or narrowing a co-organiser also retires their unused invites", () => {
  it("a revoked co-organiser cannot regain access with an older unused invite", async () => {
    const helper = await makeUser("revoked");
    // Admin first invites with broad grants, then (e.g. after a mistake) sends a narrower invite.
    const broadToken = await invite(helper.email!, [EventPermission.MANAGE_REGISTRATIONS, EventPermission.EDIT_DETAILS]);
    const narrowToken = await invite(helper.email!, [EventPermission.CHECK_IN]);
    expect((await acceptEventCollaboratorInviteToken(narrowToken, { id: helper.id, email: helper.email! })).ok).toBe(true);
    const collaborator = await prisma.eventCollaborator.findFirstOrThrow({ where: { eventId, userId: helper.id } });

    currentUserId = adminId;
    const revoked = await revokeEventCollaborator({ organisationSlug: orgSlug, eventId, collaboratorId: collaborator.id });
    expect(revoked.ok).toBe(true);

    // The removed helper accepts the leftover invite from their inbox.
    const again = await acceptEventCollaboratorInviteToken(broadToken, { id: helper.id, email: helper.email! });
    expect(again.ok).toBe(false);
    expect(await canManageRegistrationsFor({ userId: helper.id, organisationId, eventId })).toBe(false);
  });

  it("narrowing a co-organiser's grants is not undone by accepting an older invite", async () => {
    const helper = await makeUser("narrowed");
    const broadToken = await invite(helper.email!, [EventPermission.MANAGE_REGISTRATIONS]);
    const otherToken = await invite(helper.email!, [EventPermission.MANAGE_REGISTRATIONS, EventPermission.CHECK_IN]);
    expect((await acceptEventCollaboratorInviteToken(otherToken, { id: helper.id, email: helper.email! })).ok).toBe(true);
    const collaborator = await prisma.eventCollaborator.findFirstOrThrow({ where: { eventId, userId: helper.id } });

    currentUserId = adminId;
    expect((await updateEventCollaboratorPermissions({ organisationSlug: orgSlug, eventId, collaboratorId: collaborator.id, permissions: [EventPermission.CHECK_IN] })).ok).toBe(true);

    await acceptEventCollaboratorInviteToken(broadToken, { id: helper.id, email: helper.email! });
    const after = await prisma.eventCollaborator.findFirstOrThrow({ where: { eventId, userId: helper.id } });
    expect(after.permissions).toEqual([EventPermission.CHECK_IN]);
  });
  it("a newer invite to the same email replaces the older unused one", async () => {
    const helper = await makeUser("superseded");
    const older = await invite(helper.email!, [EventPermission.MANAGE_REGISTRATIONS]);
    currentUserId = adminId;
    const created = await createEventCollaboratorInvite({ organisationSlug: orgSlug, eventId, email: helper.email!, permissions: [EventPermission.CHECK_IN] });
    expect(created.ok).toBe(true);
    expect(await acceptEventCollaboratorInviteToken(older, { id: helper.id, email: helper.email! })).toEqual({ ok: false, reason: "unavailable" });
    const newer = created.ok ? created.data!.token : "";
    expect((await acceptEventCollaboratorInviteToken(newer, { id: helper.id, email: helper.email! })).ok).toBe(true);
    const grant = await prisma.eventCollaborator.findFirstOrThrow({ where: { eventId, userId: helper.id } });
    expect(grant.permissions).toEqual([EventPermission.CHECK_IN]);
  });

  it("an invite created before the grant's last change is refused even if it was never retired", async () => {
    const helper = await makeUser("stale");
    const stale = await invite(helper.email!, [EventPermission.MANAGE_REGISTRATIONS]);
    // A grant that changed after the invite was sent (e.g. created by an earlier acceptance).
    await prisma.eventCollaborator.create({ data: { eventId, userId: helper.id, permissions: [EventPermission.CHECK_IN], updatedAt: new Date(Date.now() + 1000) } });
    expect(await acceptEventCollaboratorInviteToken(stale, { id: helper.id, email: helper.email! })).toEqual({ ok: false, reason: "unavailable" });
    const grant = await prisma.eventCollaborator.findFirstOrThrow({ where: { eventId, userId: helper.id } });
    expect(grant.permissions).toEqual([EventPermission.CHECK_IN]);
  });
});
