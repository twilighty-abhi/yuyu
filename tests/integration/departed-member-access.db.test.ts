import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventPermission, MembershipRole, WebhookDeliveryStatus } from "@prisma/client";

const identity = vi.hoisted(() => ({ id: "" }));
const mail = vi.hoisted(() => ({ sendMemberAccessNotice: vi.fn(async (_params: Record<string, unknown>) => undefined) }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id }, authenticatedAt: Date.now() } : null) }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => true }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/email/accountLifecycle", async (original) => ({ ...(await original<typeof import("@/lib/email/accountLifecycle")>()), sendMemberAccessNoticeEmail: mail.sendMemberAccessNotice }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));

process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");
process.env.AUTH_SECRET ||= "integration-auth-secret-with-at-least-32-characters";
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";
// Webhook URLs in this file never receive anything; the save-time check must not need DNS.
process.env.WEBHOOKS_ALLOW_PRIVATE_TARGETS = "1";

import { prisma } from "@/lib/db";
import { removeMember, updateMemberRole } from "@/app/actions/membership";
import { leaveOrganisation } from "@/app/actions/account-organisations";
import { confirmEventCollaborator, createEventCollaboratorInvite, revokeEventCollaborator, updateEventCollaboratorPermissions } from "@/app/actions/event-collaborators";
import { createWebhookEndpoint, rotateWebhookSecret, setWebhookEndpointEnabled, updateWebhookEndpoint } from "@/app/actions/webhooks";
import { createOrgInvite } from "@/app/actions/org-invites";
import { memberStillHolds } from "@/lib/memberInviteCleanup";
import { archiveOrganisationRole, updateOrganisationRole } from "@/lib/core/organisationRoles";
import { deliverWebhookNow } from "@/lib/webhooks/delivery";
import { deleteAccountNow } from "@/lib/core/accountDeletion";
import { loadCollaboratorGrantsForReview } from "@/lib/core/memberAccessCleanup";
import { acceptEventCollaboratorInviteToken } from "@/lib/inviteAcceptance";
import { canManageRegistrationsFor } from "@/lib/eventAccess";
import { saveIntegrationConnection } from "@/lib/integrations/connections";
import { encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { setIntegrationAdapterForTests } from "@/lib/integrations/adapters";
import { encryptWebhookSecret } from "@/lib/webhooks/secrets";
import { getWebhookEndpointDetail, listWebhookEndpoints } from "@/lib/webhooks/management";
import { deliverAccountLifecycleMessage } from "@/lib/accountLifecycleMail";
import { createFakeIntegrationAdapter, type FakeIntegrationAdapter } from "../helpers/fakeIntegrationAdapter";

/*
 * What a member set up stops with their power to set it up
 * (docs/PERMISSIONS.md, "When a member loses access";
 * lib/core/memberAccessCleanup.ts), on every path: removed, left, role
 * lowered, custom role edited or archived, account deleted.
 *
 * - Integration connections they made are disconnected (credentials and
 *   syncs deleted; the provider is not asked to revoke, because that could
 *   end the same person's connection in another organisation).
 * - Webhook endpoints they created are paused with a visible reason, and an
 *   owner or admin can turn them back on.
 * - Co-organiser grants they gave are left alone, listed for review, and can
 *   be kept or removed.
 * - Another member's objects, and the same person's objects in another
 *   organisation, are never touched.
 */

const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
const email = (label: string) => `departed-${label}-${suffix}@example.test`;
let orgId = "";
let orgSlug = "";
let otherOrgId = "";
let otherOrgSlug = "";
let ownerId = "";
let stayingAdminId = "";
let outsiderId = "";
let eventId = "";
let otherEventId = "";
let fake: FakeIntegrationAdapter;
let tokenCounter = 0;

async function makeUser(label: string) {
  return prisma.user.create({ data: { name: `Departed ${label}`, email: email(`${label}-${(tokenCounter += 1)}`), emailVerified: new Date() } });
}

async function makeMember(label: string, role: MembershipRole, organisationId = orgId, customRoleId: string | null = null) {
  const user = await makeUser(label);
  await prisma.membership.create({ data: { userId: user.id, organisationId, role, customRoleId } });
  return user;
}

/** A connection with one sync, stored as the real save path stores it. Returns its id and access token. */
async function connectAs(userId: string, organisationId = orgId, forEventId = eventId) {
  const accessToken = `fake-access-${suffix}-${(tokenCounter += 1)}`;
  const connection = await prisma.integrationConnection.create({
    data: {
      organisationId,
      provider: "GOOGLE_SHEETS",
      accountLabel: "someone@example.test",
      credentialsEncrypted: encryptIntegrationCredentials(organisationId, { accessToken, refreshToken: `fake-refresh-${suffix}` }),
      connectedByUserId: userId,
      syncs: { create: { organisationId, eventId: forEventId, columns: ["name"], createdByUserId: userId } },
    },
  });
  return { id: connection.id, accessToken };
}

/** An enabled endpoint with one queued delivery. */
async function endpointBy(userId: string, organisationId = orgId) {
  const endpoint = await prisma.webhookEndpoint.create({
    data: {
      organisationId,
      url: `http://127.0.0.1:9/hooks-${(tokenCounter += 1)}`,
      eventTypes: ["registration.created"],
      secretEncrypted: encryptWebhookSecret(`whsec_${suffix}`),
      createdByUserId: userId,
      deliveries: { create: { organisationId, eventId: `evt_${suffix}_${tokenCounter}`, eventType: "registration.created", payload: { id: "x" } } },
    },
  });
  return endpoint.id;
}

/** A co-organiser grant this member gave to the outsider account on an event. */
async function grantGivenBy(userId: string | null, forEventId = eventId, toUserId = outsiderId) {
  const grant = await prisma.eventCollaborator.upsert({
    where: { eventId_userId: { eventId: forEventId, userId: toUserId } },
    create: { eventId: forEventId, userId: toUserId, permissions: [EventPermission.MANAGE_REGISTRATIONS, EventPermission.CHECK_IN], grantedByUserId: userId },
    update: { permissions: [EventPermission.MANAGE_REGISTRATIONS, EventPermission.CHECK_IN], grantedByUserId: userId },
  });
  return grant.id;
}

const reviewIds = async (organisationId = orgId) => (await loadCollaboratorGrantsForReview(prisma, organisationId)).map((grant) => grant.id);
const endpointState = async (id: string, organisationId = orgId) => (await listWebhookEndpoints(organisationId)).find((endpoint) => endpoint.id === id)?.state;
const connectionExists = async (id: string) => (await prisma.integrationConnection.count({ where: { id } })) === 1;

async function latestAudit(action: string, where: Record<string, unknown> = {}) {
  return prisma.auditEvent.findFirst({ where: { organisationId: orgId, action, ...where }, orderBy: { createdAt: "desc" }, select: { metadata: true, actorUserId: true, targetId: true } });
}

async function noticesFor(organisationId = orgId) {
  const rows = await prisma.outboxMessage.findMany({ where: { kind: "member-access-notice", organisationId }, orderBy: { createdAt: "asc" } });
  return rows.map((row) => row.payload as Record<string, unknown>);
}

describe.sequential("what a member set up stops when they lose access", () => {
  beforeAll(async () => {
    const [owner, stayingAdmin, outsider, organisation, other] = await Promise.all([
      makeUser("owner"),
      makeUser("staying-admin"),
      makeUser("outsider"),
      prisma.organisation.create({ data: { name: "Departed org", slug: `departed-a-${suffix}` } }),
      prisma.organisation.create({ data: { name: "Departed other org", slug: `departed-b-${suffix}` } }),
    ]);
    ownerId = owner.id;
    stayingAdminId = stayingAdmin.id;
    outsiderId = outsider.id;
    orgId = organisation.id;
    orgSlug = organisation.slug;
    otherOrgId = other.id;
    otherOrgSlug = other.slug;
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgId, role: "OWNER" },
        { userId: stayingAdminId, organisationId: orgId, role: "ADMIN" },
        { userId: stayingAdminId, organisationId: otherOrgId, role: "OWNER" },
      ],
    });
    const when = { startDateTime: new Date("2031-01-01T10:00:00.000Z"), endDateTime: new Date("2031-01-01T11:00:00.000Z"), timezone: "UTC" };
    const [event, otherEvent] = await Promise.all([
      prisma.event.create({ data: { organisationId: orgId, title: "Departed event", slug: `departed-event-${suffix}`, ...when } }),
      prisma.event.create({ data: { organisationId: otherOrgId, title: "Departed other event", slug: `departed-other-event-${suffix}`, ...when } }),
    ]);
    eventId = event.id;
    otherEventId = otherEvent.id;
  });

  beforeEach(async () => {
    fake = createFakeIntegrationAdapter();
    setIntegrationAdapterForTests("GOOGLE_SHEETS", fake.adapter);
    identity.id = "";
    await prisma.outboxMessage.deleteMany({ where: { kind: "member-access-notice", organisationId: { in: [orgId, otherOrgId] } } });
    await prisma.eventCollaborator.deleteMany({ where: { eventId: { in: [eventId, otherEventId] } } });
  });

  afterAll(async () => {
    identity.id = "";
    setIntegrationAdapterForTests("GOOGLE_SHEETS", null);
    await prisma.outboxMessage.deleteMany({ where: { OR: [{ organisationId: { in: [orgId, otherOrgId].filter(Boolean) } }, { payload: { path: ["to"], string_contains: suffix } }] } });
    await prisma.organisation.deleteMany({ where: { id: { in: [orgId, otherOrgId].filter(Boolean) } } });
    const users = await prisma.user.findMany({ where: { email: { endsWith: `-${suffix}@example.test` } }, select: { id: true } });
    await prisma.auditEvent.deleteMany({ where: { OR: [{ actorUserId: { in: users.map((user) => user.id) } }, { targetId: { in: users.map((user) => user.id) } }] } });
    await prisma.user.deleteMany({ where: { id: { in: users.map((user) => user.id) } } });
    await prisma.$disconnect();
  });

  /** Everything one admin could leave behind in the main organisation, plus the same in another organisation and another admin's objects. */
  async function seedFor(userId: string) {
    await prisma.membership.upsert({ where: { userId_organisationId: { userId, organisationId: otherOrgId } }, create: { userId, organisationId: otherOrgId, role: "ADMIN" }, update: {} });
    const mine = { connection: await connectAs(userId), endpointId: await endpointBy(userId), grantId: await grantGivenBy(userId) };
    const elsewhere = { connection: await connectAs(userId, otherOrgId, otherEventId), endpointId: await endpointBy(userId, otherOrgId), grantId: await grantGivenBy(userId, otherEventId) };
    const colleague = { connection: await connectAs(stayingAdminId), endpointId: await endpointBy(stayingAdminId) };
    return { mine, elsewhere, colleague };
  }

  async function expectStopped(seed: Awaited<ReturnType<typeof seedFor>>, auditAction: string, reason: string) {
    // Their connection is gone with its sync and stored credentials. The provider is never asked
    // to revoke: Google revokes per account, which would end their connection in the other organisation.
    expect(await connectionExists(seed.mine.connection.id)).toBe(false);
    expect(await prisma.integrationSync.count({ where: { connectionId: seed.mine.connection.id } })).toBe(0);
    expect(fake.revoked).toEqual([]);
    expect(fake.calls).toEqual([]);
    // Their webhook is paused, not deleted, with the reason; its queued delivery will not be sent.
    expect(await endpointState(seed.mine.endpointId)).toBe("paused_creator");
    const paused = await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: seed.mine.endpointId } });
    expect(paused).toMatchObject({ enabled: false, disabledReason: "creator_lost_access" });
    expect(paused.disabledAt).toBeInstanceOf(Date);
    expect(await prisma.webhookDelivery.count({ where: { endpointId: seed.mine.endpointId, status: WebhookDeliveryStatus.PENDING } })).toBe(0);
    // The access they gave someone else is not deleted, and is listed for review.
    await expect(canManageRegistrationsFor({ userId: outsiderId, organisationId: orgId, eventId })).resolves.toBe(true);
    expect(await reviewIds()).toEqual([seed.mine.grantId]);

    // Another member's connection and webhook are untouched.
    expect(await connectionExists(seed.colleague.connection.id)).toBe(true);
    expect(await prisma.integrationSync.count({ where: { connectionId: seed.colleague.connection.id } })).toBe(1);
    expect(await endpointState(seed.colleague.endpointId)).toBe("enabled");
    expect(await prisma.webhookDelivery.count({ where: { endpointId: seed.colleague.endpointId, status: WebhookDeliveryStatus.PENDING } })).toBe(1);
    // So is everything the same person set up in another organisation.
    expect(await connectionExists(seed.elsewhere.connection.id)).toBe(true);
    expect(await endpointState(seed.elsewhere.endpointId, otherOrgId)).toBe("enabled");
    expect(await reviewIds(otherOrgId)).toEqual([]);
    expect(await noticesFor(otherOrgId)).toEqual([]);

    // Audit: the membership event counts everything; each automatic action has its own event.
    const membershipAudit = await latestAudit(auditAction);
    expect(membershipAudit?.metadata).toMatchObject({ integrationsDisconnected: 1, integrationSyncsStopped: 1, webhooksPaused: 1, coOrganiserGrantsToReview: 1 });
    const disconnected = await latestAudit("INTEGRATION_DISCONNECTED", { targetId: seed.mine.connection.id });
    expect(disconnected?.metadata).toEqual({ provider: "GOOGLE_SHEETS", syncCount: 1, revoked: false, automatic: true, reason: `connector_${reason}` });
    const pausedAudit = await latestAudit("WEBHOOK_ENDPOINT_PAUSED", { targetId: seed.mine.endpointId });
    expect(pausedAudit?.metadata).toMatchObject({ automatic: true, reason: `creator_${reason}` });
    // No address, name or token in any of it.
    const written = JSON.stringify([membershipAudit, disconnected, pausedAudit]);
    expect(written).not.toContain("@");
    expect(written).not.toContain(seed.mine.connection.accessToken);

    // The owner is told, with counts only.
    const notices = await noticesFor();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ userId: ownerId, organisationId: orgId, reason, integrationsDisconnected: 1, webhooksPaused: 1, coOrganiserGrantsToReview: 1, apiClientsKept: 0 });
  }

  it("removing an admin disconnects their integrations, pauses their webhooks and lists the access they gave for review", async () => {
    const admin = await makeMember("removed-admin", "ADMIN");
    const seed = await seedFor(admin.id);
    identity.id = ownerId;
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: admin.id })).resolves.toEqual({ ok: true });
    await expectStopped(seed, "MEMBER_REMOVED", "removed");
  });

  it("an admin who leaves gets the same treatment", async () => {
    const admin = await makeMember("leaving-admin", "ADMIN");
    const seed = await seedFor(admin.id);
    identity.id = admin.id;
    await expect(leaveOrganisation({ organisationSlug: orgSlug })).resolves.toEqual({ ok: true });
    await expectStopped(seed, "ORGANISATION_MEMBER_LEFT", "left");
  });

  it("demoting an admin to member does the same, and they stay a member", async () => {
    const admin = await makeMember("demoted-admin", "ADMIN");
    const seed = await seedFor(admin.id);
    identity.id = ownerId;
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: admin.id, role: "MEMBER" })).resolves.toEqual({ ok: true });
    await expectStopped(seed, "MEMBERSHIP_ROLE_CHANGED", "role_changed");
    expect(await prisma.membership.count({ where: { organisationId: orgId, userId: admin.id, role: "MEMBER" } })).toBe(1);
  });

  it("a custom role never keeps webhooks.manage: demoting an admin to one pauses their webhook too", async () => {
    // A role saved with it before it stopped being grantable (docs/PERMISSIONS.md#custom-roles) still gives nothing.
    const role = await prisma.organisationRole.create({ data: { organisationId: orgId, name: `Hooks ${suffix}`, description: "", permissions: ["webhooks.manage", "members.invite"] } });
    const admin = await makeMember("custom-demoted", "ADMIN");
    const connection = await connectAs(admin.id);
    const endpointId = await endpointBy(admin.id);
    const colleagueEndpointId = await endpointBy(stayingAdminId);
    identity.id = ownerId;
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: admin.id, role: "MEMBER", customRoleId: role.id })).resolves.toEqual({ ok: true });
    expect(await connectionExists(connection.id)).toBe(false);
    expect(await endpointState(endpointId)).toBe("paused_creator");
    expect(await endpointState(colleagueEndpointId)).toBe("enabled");
    expect((await latestAudit("MEMBERSHIP_ROLE_CHANGED", { targetId: (await prisma.membership.findFirstOrThrow({ where: { organisationId: orgId, userId: admin.id } })).id }))?.metadata).toMatchObject({ webhooksPaused: 1 });
  });

  it("archiving a custom role pauses the webhooks its members created with it", async () => {
    // A role saved while webhooks.manage was grantable, and an endpoint its holder made then.
    const role = await prisma.organisationRole.create({ data: { organisationId: orgId, name: `Hooks archive ${suffix}`, description: "", permissions: ["webhooks.manage"] } });
    const member = await makeMember("role-holder", "MEMBER", orgId, role.id);
    const endpointId = await endpointBy(member.id);
    const colleagueEndpointId = await endpointBy(stayingAdminId);
    await expect(archiveOrganisationRole({ organisationId: orgId, actorUserId: ownerId }, { roleId: role.id })).resolves.toMatchObject({ ok: true, data: { members: 1 } });
    expect(await endpointState(endpointId)).toBe("paused_creator");
    expect(await endpointState(colleagueEndpointId)).toBe("enabled");
    expect((await latestAudit("ORGANISATION_ROLE_ARCHIVED", { targetId: role.id }))?.metadata).toMatchObject({ webhooksPaused: 1 });
  });

  it("editing a custom role, or moving its holder to another one, pauses the webhooks the holder answers for", async () => {
    const role = await prisma.organisationRole.create({ data: { organisationId: orgId, name: `Hooks edit ${suffix}`, description: "", permissions: ["webhooks.manage", "analytics.view"] } });
    const edited = await makeMember("role-edited", "MEMBER", orgId, role.id);
    const editedEndpoint = await endpointBy(edited.id);
    const current = await prisma.organisationRole.findUniqueOrThrow({ where: { id: role.id } });
    // The diff the owner sees shows nothing about webhooks (they were never effectively held), but the endpoint stops.
    const updated = await updateOrganisationRole({ organisationId: orgId, actorUserId: ownerId }, { roleId: role.id, name: current.name, description: "", permissions: ["analytics.view", "members.invite"], expectedUpdatedAt: current.updatedAt });
    expect(updated).toMatchObject({ ok: true, data: { lost: [], members: 1 } });
    expect(await endpointState(editedEndpoint)).toBe("paused_creator");
    expect((await latestAudit("ORGANISATION_ROLE_UPDATED", { targetId: role.id }))?.metadata).toMatchObject({ webhooksPaused: 1 });

    const other = await prisma.organisationRole.create({ data: { organisationId: orgId, name: `Hooks other ${suffix}`, description: "", permissions: ["analytics.view"] } });
    const moved = await makeMember("role-moved", "MEMBER", orgId, role.id);
    const movedEndpoint = await endpointBy(moved.id);
    identity.id = ownerId;
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: moved.id, role: "MEMBER", customRoleId: other.id })).resolves.toEqual({ ok: true });
    expect(await endpointState(movedEndpoint)).toBe("paused_creator");
  });

  it("pauses at send time an endpoint whose creator no longer manages webhooks, instead of delivering", async () => {
    const role = await prisma.organisationRole.create({ data: { organisationId: orgId, name: `Hooks send ${suffix}`, description: "", permissions: ["webhooks.manage"] } });
    const holder = await makeMember("send-holder", "MEMBER", orgId, role.id);
    const endpointId = await endpointBy(holder.id);
    const delivery = await prisma.webhookDelivery.findFirstOrThrow({ where: { endpointId } });
    const before = await prisma.outboxMessage.count({ where: { kind: "member-access-notice", organisationId: orgId } });
    await expect(deliverWebhookNow(delivery.id)).resolves.toMatchObject({ ok: false, error: "Endpoint paused", statusCode: null });
    expect(await endpointState(endpointId)).toBe("paused_creator");
    expect(await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).toMatchObject({ status: WebhookDeliveryStatus.FAILED, lastError: "Endpoint paused", lastStatusCode: null });
    expect((await latestAudit("WEBHOOK_ENDPOINT_PAUSED", { targetId: endpointId }))?.metadata).toMatchObject({ automatic: true, reason: "creator_role_changed" });
    // The other owners are told, as for any role change that paused something.
    expect(await prisma.outboxMessage.count({ where: { kind: "member-access-notice", organisationId: orgId } })).toBeGreaterThan(before);

    // An endpoint an admin answers for is checked and left alone (it goes on to the network step).
    const adminEndpoint = await endpointBy(stayingAdminId);
    const adminDelivery = await prisma.webhookDelivery.findFirstOrThrow({ where: { endpointId: adminEndpoint } });
    const sent = await deliverWebhookNow(adminDelivery.id);
    expect(sent?.error).not.toBe("Endpoint paused");
    expect(await endpointState(adminEndpoint)).toBe("enabled");
  });

  it("deleting an account stops what the person set up in the organisations they were still in", async () => {
    const admin = await makeMember("deleted-admin", "ADMIN");
    const connection = await connectAs(admin.id);
    const endpointId = await endpointBy(admin.id);
    const grantId = await grantGivenBy(admin.id);
    const colleague = await connectAs(stayingAdminId);
    const due = new Date(Date.now() - 60_000);
    await prisma.user.update({ where: { id: admin.id }, data: { deleteRequestedAt: due, deleteScheduledAt: due } });

    await expect(deleteAccountNow(admin.id)).resolves.toMatchObject({ status: "deleted" });
    expect(await connectionExists(connection.id)).toBe(false);
    expect(fake.revoked).toEqual([]);
    expect(await connectionExists(colleague.id)).toBe(true);
    expect(await endpointState(endpointId)).toBe("paused_creator");
    // The grant they gave still stands and still shows for review although their account is gone.
    expect(await reviewIds()).toEqual([grantId]);
    const ended = await latestAudit("MEMBER_ACCESS_ENDED");
    expect(ended?.actorUserId).toBeNull();
    expect(ended?.metadata).toMatchObject({ reason: "account_deleted", integrationsDisconnected: 1, webhooksPaused: 1, coOrganiserGrantsToReview: 1 });
    expect((await noticesFor())[0]).toMatchObject({ userId: ownerId, reason: "account_deleted" });
  });

  it("nothing is done, audited as stopped, or emailed for a member who set nothing up", async () => {
    const member = await makeMember("plain-member", "MEMBER");
    const colleague = await seedColleagueOnly();
    identity.id = ownerId;
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: member.id })).resolves.toEqual({ ok: true });
    expect((await latestAudit("MEMBER_REMOVED"))?.metadata).toMatchObject({ integrationsDisconnected: 0, webhooksPaused: 0, coOrganiserGrantsToReview: 0, apiClientsKept: 0 });
    expect(await noticesFor()).toEqual([]);
    expect(await connectionExists(colleague.connection.id)).toBe(true);
    expect(await endpointState(colleague.endpointId)).toBe("enabled");
    expect(fake.revoked).toEqual([]);
  });

  async function seedColleagueOnly() {
    return { connection: await connectAs(stayingAdminId), endpointId: await endpointBy(stayingAdminId) };
  }

  it("API clients stay with the organisation; the audit and the notice say how many active ones a leaving owner created", async () => {
    const coOwner = await makeMember("co-owner", "OWNER");
    const client = await prisma.apiClient.create({ data: { organisationId: orgId, name: `Client ${suffix}` } });
    const disabledClient = await prisma.apiClient.create({ data: { organisationId: orgId, name: `Old client ${suffix}`, status: "DISABLED" } });
    await prisma.auditEvent.createMany({
      data: [client, disabledClient].map((row) => ({ action: "API_CLIENT_CREATED", actorUserId: coOwner.id, organisationId: orgId, targetType: "ApiClient", targetId: row.id })),
    });
    identity.id = coOwner.id;
    await expect(leaveOrganisation({ organisationSlug: orgSlug })).resolves.toEqual({ ok: true });
    expect((await latestAudit("ORGANISATION_MEMBER_LEFT", { actorUserId: coOwner.id }))?.metadata).toMatchObject({ apiClientsKept: 1 });
    expect(await prisma.apiClient.findUniqueOrThrow({ where: { id: client.id } })).toMatchObject({ status: "ACTIVE" });
    expect((await noticesFor())[0]).toMatchObject({ userId: ownerId, apiClientsKept: 1, integrationsDisconnected: 0 });
  });

  it("an owner or admin keeps or removes reviewed access; nobody else can", async () => {
    const admin = await makeMember("granting-admin", "ADMIN");
    const plainMember = await makeMember("plain-reviewer", "MEMBER");
    const second = await makeUser("second-outsider");
    const keepId = await grantGivenBy(admin.id);
    const removeId = await grantGivenBy(admin.id, eventId, second.id);
    // A grant with no recorded giver (made before this was recorded) is never listed.
    const legacy = await makeUser("legacy-outsider");
    await grantGivenBy(null, eventId, legacy.id);
    // While the giver still manages co-organisers, nothing needs review.
    expect(await reviewIds()).toEqual([]);

    identity.id = ownerId;
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: admin.id })).resolves.toEqual({ ok: true });
    expect((await reviewIds()).sort()).toEqual([keepId, removeId].sort());

    // A plain member, the co-organiser themselves and another organisation's owner are refused.
    for (const userId of [plainMember.id, outsiderId]) {
      identity.id = userId;
      await expect(confirmEventCollaborator({ organisationSlug: orgSlug, eventId, collaboratorId: keepId })).resolves.toMatchObject({ ok: false });
    }
    identity.id = stayingAdminId;
    await expect(confirmEventCollaborator({ organisationSlug: otherOrgSlug, eventId, collaboratorId: keepId })).resolves.toMatchObject({ ok: false });
    await expect(confirmEventCollaborator({ organisationSlug: otherOrgSlug, eventId: otherEventId, collaboratorId: keepId })).resolves.toMatchObject({ ok: false });
    expect((await reviewIds()).sort()).toEqual([keepId, removeId].sort());

    // Keep: the confirming admin becomes the recorded giver; the grants and their age do not change.
    const before = await prisma.eventCollaborator.findUniqueOrThrow({ where: { id: keepId } });
    await expect(confirmEventCollaborator({ organisationSlug: orgSlug, eventId, collaboratorId: keepId })).resolves.toEqual({ ok: true });
    const after = await prisma.eventCollaborator.findUniqueOrThrow({ where: { id: keepId } });
    expect(after).toMatchObject({ grantedByUserId: stayingAdminId, permissions: before.permissions });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect((await latestAudit("EVENT_COLLABORATOR_CONFIRMED", { targetId: keepId }))?.actorUserId).toBe(stayingAdminId);
    expect(await reviewIds()).toEqual([removeId]);

    // Remove: the access ends.
    await expect(revokeEventCollaborator({ organisationSlug: orgSlug, eventId, collaboratorId: removeId })).resolves.toEqual({ ok: true });
    expect(await reviewIds()).toEqual([]);
    await expect(canManageRegistrationsFor({ userId: second.id, organisationId: orgId, eventId })).resolves.toBe(false);
    await expect(canManageRegistrationsFor({ userId: outsiderId, organisationId: orgId, eventId })).resolves.toBe(true);
  });

  it("records who gave a grant when an invite is accepted, and whoever changes the grants takes it over", async () => {
    const admin = await makeMember("inviting-admin", "ADMIN");
    const invitee = await makeUser("invitee");
    identity.id = admin.id;
    const invited = await createEventCollaboratorInvite({ organisationSlug: orgSlug, eventId, email: invitee.email!, permissions: [EventPermission.CHECK_IN] });
    if (!invited.ok || !invited.data) throw new Error("invite failed");
    await expect(acceptEventCollaboratorInviteToken(invited.data.token, { id: invitee.id, email: invitee.email! })).resolves.toMatchObject({ ok: true });
    const grant = await prisma.eventCollaborator.findFirstOrThrow({ where: { eventId, userId: invitee.id } });
    expect(grant.grantedByUserId).toBe(admin.id);

    identity.id = ownerId;
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: admin.id, role: "MEMBER" })).resolves.toEqual({ ok: true });
    expect(await reviewIds()).toEqual([grant.id]);
    // The demoted admin can no longer invite.
    identity.id = admin.id;
    await expect(createEventCollaboratorInvite({ organisationSlug: orgSlug, eventId, email: invitee.email!, permissions: [EventPermission.CHECK_IN] })).resolves.toMatchObject({ ok: false });
    identity.id = ownerId;
    await expect(updateEventCollaboratorPermissions({ organisationSlug: orgSlug, eventId, collaboratorId: grant.id, permissions: [EventPermission.CHECK_IN, EventPermission.EDIT_DETAILS] })).resolves.toEqual({ ok: true });
    expect((await prisma.eventCollaborator.findUniqueOrThrow({ where: { id: grant.id } })).grantedByUserId).toBe(ownerId);
    expect(await reviewIds()).toEqual([]);
  });

  it("an owner turns a paused webhook back on and takes it over; it is not paused again when its first creator goes", async () => {
    const admin = await makeMember("webhook-admin", "ADMIN");
    const endpointId = await endpointBy(admin.id);
    identity.id = ownerId;
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: admin.id, role: "MEMBER" })).resolves.toEqual({ ok: true });
    expect((await getWebhookEndpointDetail(orgId, endpointId))?.endpoint.state).toBe("paused_creator");

    // The demoted creator cannot turn it back on, and cannot create another.
    identity.id = admin.id;
    await expect(setWebhookEndpointEnabled({ organisationSlug: orgSlug, endpointId, enabled: true })).resolves.toMatchObject({ ok: false });
    await expect(createWebhookEndpoint({ organisationSlug: orgSlug, url: "https://hooks.example.test/new", description: "", eventTypes: ["registration.created"] })).resolves.toMatchObject({ ok: false });
    expect(await endpointState(endpointId)).toBe("paused_creator");

    identity.id = ownerId;
    await expect(setWebhookEndpointEnabled({ organisationSlug: orgSlug, endpointId, enabled: true })).resolves.toEqual({ ok: true });
    expect(await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: endpointId } })).toMatchObject({ enabled: true, disabledReason: null, disabledAt: null, createdByUserId: ownerId });
    expect((await latestAudit("WEBHOOK_ENDPOINT_ENABLED", { targetId: endpointId }))?.metadata).toMatchObject({ afterCreatorLostAccess: true });

    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: admin.id })).resolves.toEqual({ ok: true });
    expect(await endpointState(endpointId)).toBe("enabled");
  });

  it("an endpoint that was already off is marked for the same review, without touching its deliveries", async () => {
    const admin = await makeMember("off-admin", "ADMIN");
    const endpointId = await endpointBy(admin.id);
    const switchedOffAt = new Date("2030-01-01T00:00:00.000Z");
    await prisma.webhookEndpoint.update({ where: { id: endpointId }, data: { enabled: false, disabledReason: null, disabledAt: switchedOffAt } });
    const autoDisabledId = await endpointBy(admin.id);
    await prisma.webhookEndpoint.update({ where: { id: autoDisabledId }, data: { enabled: false, disabledReason: "auto_disabled", disabledAt: switchedOffAt } });
    const colleagueOffId = await endpointBy(stayingAdminId);
    await prisma.webhookEndpoint.update({ where: { id: colleagueOffId }, data: { enabled: false, disabledReason: null, disabledAt: switchedOffAt } });

    identity.id = ownerId;
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: admin.id })).resolves.toEqual({ ok: true });
    for (const id of [endpointId, autoDisabledId]) {
      expect(await endpointState(id)).toBe("paused_creator");
      expect(await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } })).toMatchObject({ enabled: false, disabledReason: "creator_lost_access", disabledAt: switchedOffAt });
      // Nothing was sending, so nothing is failed.
      expect(await prisma.webhookDelivery.count({ where: { endpointId: id, status: WebhookDeliveryStatus.PENDING } })).toBe(1);
      expect((await latestAudit("WEBHOOK_ENDPOINT_PAUSED", { targetId: id }))?.metadata).toMatchObject({ automatic: true, alreadyOff: true, reason: "creator_removed" });
    }
    expect(await endpointState(colleagueOffId)).toBe("disabled");
    // Nothing stopped, so the count is zero and nobody is emailed.
    expect((await latestAudit("MEMBER_REMOVED"))?.metadata).toMatchObject({ webhooksPaused: 0 });
    expect(await noticesFor()).toEqual([]);

    // Turning one on later is a takeover, as for an endpoint that was paused.
    await expect(setWebhookEndpointEnabled({ organisationSlug: orgSlug, endpointId, enabled: true })).resolves.toEqual({ ok: true });
    expect(await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: endpointId } })).toMatchObject({ enabled: true, disabledReason: null, createdByUserId: ownerId });
  });

  it("changing where an endpoint sends, or rotating its secret, makes the editor answer for it", async () => {
    const admin = await makeMember("redirecting-admin", "ADMIN");
    const redirectedId = await endpointBy(ownerId);
    const rotatedId = await endpointBy(ownerId);
    const describedId = await endpointBy(ownerId);
    const original = await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: describedId } });

    identity.id = admin.id;
    await expect(updateWebhookEndpoint({ organisationSlug: orgSlug, endpointId: redirectedId, url: `http://127.0.0.1:9/elsewhere-${suffix}`, description: "", eventTypes: ["registration.created"] })).resolves.toEqual({ ok: true });
    await expect(rotateWebhookSecret({ organisationSlug: orgSlug, endpointId: rotatedId })).resolves.toMatchObject({ ok: true });
    // A description-only edit decides nothing about where data goes: the owner still answers for it.
    await expect(updateWebhookEndpoint({ organisationSlug: orgSlug, endpointId: describedId, url: original.url, description: "Renamed", eventTypes: ["registration.created"] })).resolves.toEqual({ ok: true });
    expect((await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: redirectedId } })).createdByUserId).toBe(admin.id);
    expect((await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: rotatedId } })).createdByUserId).toBe(admin.id);
    expect((await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: describedId } })).createdByUserId).toBe(ownerId);

    // The admin is removed: the endpoints they redirected or re-keyed are paused, the owner's is not.
    identity.id = ownerId;
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: admin.id })).resolves.toEqual({ ok: true });
    expect(await endpointState(redirectedId)).toBe("paused_creator");
    expect(await endpointState(rotatedId)).toBe("paused_creator");
    expect(await endpointState(describedId)).toBe("enabled");
    expect((await latestAudit("MEMBER_REMOVED"))?.metadata).toMatchObject({ webhooksPaused: 2 });
  });

  it("re-reads the permission under the member's lock, for built-in and custom roles", async () => {
    const role = await prisma.organisationRole.create({ data: { organisationId: orgId, name: `Lock ${suffix}`, description: "", permissions: ["webhooks.manage", "members.invite"] } });
    const holder = await makeMember("lock-holder", "MEMBER", orgId, role.id);
    const plain = await makeMember("lock-plain", "MEMBER");
    const holds = (userId: string, permission: Parameters<typeof memberStillHolds>[3], organisationId = orgId) => prisma.$transaction((tx) => memberStillHolds(tx, userId, organisationId, permission));
    await expect(holds(stayingAdminId, "webhooks.manage")).resolves.toBe(true);
    await expect(holds(holder.id, "members.invite")).resolves.toBe(true);
    // Not grantable: a stored webhooks.manage gives nothing, so the holder can't create or take over an endpoint.
    await expect(holds(holder.id, "webhooks.manage")).resolves.toBe(false);
    await expect(holds(holder.id, "integrations.manage")).resolves.toBe(false);
    await expect(holds(plain.id, "webhooks.manage")).resolves.toBe(false);
    await expect(holds(outsiderId, "webhooks.manage")).resolves.toBe(false);
    // The owner of the other organisation holds nothing in this one.
    await expect(holds(ownerId, "webhooks.manage", otherOrgId)).resolves.toBe(false);
    await expect(archiveOrganisationRole({ organisationId: orgId, actorUserId: ownerId }, { roleId: role.id })).resolves.toMatchObject({ ok: true });
    await expect(holds(holder.id, "members.invite")).resolves.toBe(false);
  });

  it("a member invite link cannot be created by someone who no longer invites members", async () => {
    const admin = await makeMember("link-admin", "ADMIN");
    identity.id = admin.id;
    const created = await createOrgInvite({ organisationSlug: orgSlug });
    expect(created).toMatchObject({ ok: true });
    expect(await prisma.organisationInvite.count({ where: { organisationId: orgId, createdByUserId: admin.id, usedAt: null } })).toBe(1);
    expect((await latestAudit("ORGANISATION_INVITE_CREATED", { actorUserId: admin.id }))?.targetId).toBe(created.ok ? created.data?.inviteId : "");

    identity.id = ownerId;
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: admin.id, role: "MEMBER" })).resolves.toEqual({ ok: true });
    expect(await prisma.organisationInvite.count({ where: { organisationId: orgId, createdByUserId: admin.id } })).toBe(0);
    identity.id = admin.id;
    await expect(createOrgInvite({ organisationSlug: orgSlug })).resolves.toMatchObject({ ok: false });
    expect(await prisma.organisationInvite.count({ where: { organisationId: orgId, createdByUserId: admin.id } })).toBe(0);
  });

  it("removes a member whose connection carries many sync rows well inside the transaction limit", async () => {
    const ROWS_PER_SYNC = 20_000;
    const admin = await makeMember("big-sync-admin", "ADMIN");
    const connection = await connectAs(admin.id);
    await prisma.integrationSync.create({ data: { organisationId: orgId, connectionId: connection.id, eventId, columns: ["name", "email"], createdByUserId: admin.id } });
    const syncs = await prisma.integrationSync.findMany({ where: { connectionId: connection.id }, select: { id: true } });
    expect(syncs).toHaveLength(2);
    for (const sync of syncs) {
      await prisma.$executeRaw`INSERT INTO "IntegrationSyncRow" ("id", "syncId", "externalId", "dirty", "version", "createdAt") SELECT ${`big-${suffix}-${sync.id}-`} || n, ${sync.id}, 'row-' || n, false, 1, now() FROM generate_series(1, ${ROWS_PER_SYNC}) AS n`;
    }
    expect(await prisma.integrationSyncRow.count({ where: { sync: { connectionId: connection.id } } })).toBe(2 * ROWS_PER_SYNC);
    const colleague = await connectAs(stayingAdminId);

    identity.id = ownerId;
    const started = performance.now();
    await expect(removeMember({ organisationSlug: orgSlug, targetUserId: admin.id })).resolves.toEqual({ ok: true });
    const elapsed = performance.now() - started;

    expect(await connectionExists(connection.id)).toBe(false);
    expect(await prisma.integrationSyncRow.count({ where: { syncId: { in: syncs.map((sync) => sync.id) } } })).toBe(0);
    expect(await connectionExists(colleague.id)).toBe(true);
    expect((await latestAudit("MEMBER_REMOVED"))?.metadata).toMatchObject({ integrationsDisconnected: 1, integrationSyncsStopped: 2 });
    // Measured on a development laptop (PostgreSQL 15): about 20 ms for these 40,000 rows and about
    // 250 ms for 500,000. The explicit limit is 60 s (MEMBERSHIP_CHANGE_TRANSACTION).
    expect(elapsed).toBeLessThan(30_000);
  }, 120_000);

  it("a connection cannot be saved for someone who no longer manages integrations", async () => {
    const admin = await makeMember("late-connector", "ADMIN");
    const input = { organisationId: orgId, provider: "GOOGLE_SHEETS" as const, accountLabel: "late@example.test", credentials: { accessToken: `late-${suffix}` }, scopes: [] };
    identity.id = ownerId;
    await expect(updateMemberRole({ organisationSlug: orgSlug, targetUserId: admin.id, role: "MEMBER" })).resolves.toEqual({ ok: true });
    await expect(saveIntegrationConnection({ ...input, connectedByUserId: admin.id })).resolves.toEqual({ ok: false, error: "not-found" });
    await expect(saveIntegrationConnection({ ...input, connectedByUserId: outsiderId })).resolves.toEqual({ ok: false, error: "not-found" });
    expect(await prisma.integrationConnection.count({ where: { organisationId: orgId, connectedByUserId: { in: [admin.id, outsiderId] } } })).toBe(0);
    await expect(saveIntegrationConnection({ ...input, connectedByUserId: stayingAdminId })).resolves.toMatchObject({ ok: true });
  });

  it("the notice goes only to someone who still owns the organisation", async () => {
    const payload = { to: "", userId: "", organisationId: orgId, reason: "removed", integrationsDisconnected: 1, webhooksPaused: 0, coOrganiserGrantsToReview: 2, apiClientsKept: 0 };
    const owner = await prisma.user.findUniqueOrThrow({ where: { id: ownerId } });
    const admin = await prisma.user.findUniqueOrThrow({ where: { id: stayingAdminId } });
    await expect(deliverAccountLifecycleMessage("member-access-notice", { ...payload, to: owner.email!, userId: ownerId }, "<m1@example.test>")).resolves.toBe("sent");
    expect(mail.sendMemberAccessNotice).toHaveBeenCalledTimes(1);
    expect(mail.sendMemberAccessNotice.mock.calls[0]![0]).toMatchObject({ to: owner.email, organisationName: "Departed org", reason: "removed", integrationsDisconnected: 1, coOrganiserGrantsToReview: 2 });
    expect(String(mail.sendMemberAccessNotice.mock.calls[0]![0].dashboardUrl)).toMatch(new RegExp(`/dashboard/${orgSlug}$`));
    await expect(deliverAccountLifecycleMessage("member-access-notice", { ...payload, to: admin.email!, userId: stayingAdminId }, "<m2@example.test>")).resolves.toBe("drop");
    await expect(deliverAccountLifecycleMessage("member-access-notice", { ...payload, to: "someone-else@example.test", userId: ownerId }, "<m3@example.test>")).resolves.toBe("drop");
    await expect(deliverAccountLifecycleMessage("member-access-notice", { ...payload, to: owner.email!, userId: ownerId, reason: "other" }, "<m4@example.test>")).resolves.toBe("invalid");
    expect(mail.sendMemberAccessNotice).toHaveBeenCalledTimes(1);
  });
});
