import "server-only";

import { ApiClientStatus, MembershipRole, WebhookDeliveryStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { enqueueMemberAccessNotices, type MemberAccessNoticePayload } from "@/lib/accountLifecycleMail";
import { revokeMcpGrantsForMembership } from "@/lib/core/mcpConnections";
import { deleteIntegrationConnection, INTEGRATION_DISCONNECT_TRANSACTION } from "@/lib/integrations/disconnect";
import { memberStillHolds, removeCoOrganiserAccess, revokeInvitesCreatedBy, revokeInvitesForLostPermissions } from "@/lib/memberInviteCleanup";
import { CUSTOM_ROLE_GRANT_SELECT, hasOrgPermission, ORG_PERMISSIONS, type OrgPermission } from "@/lib/permissionCatalogue";
import { WEBHOOK_CREATOR_LOST_ACCESS_REASON } from "@/lib/webhooks/eventTypes";
import { webhookHostLabel } from "@/lib/webhooks/urlSafety";

/*
 * What a member set up stops with their power to set it up
 * (docs/PERMISSIONS.md, "When a member loses access").
 *
 * Every path where a member loses an organisation permission calls one of
 * the two functions below inside the transaction that changes the
 * membership: removal (app/actions/membership.ts), leaving
 * (app/actions/account-organisations.ts), a role change, a custom role edit
 * or archive (lib/core/organisationRoles.ts) and account deletion
 * (lib/core/accountDeletion.ts). Each rule is keyed to the permission the
 * object needs:
 *
 * - `integrations.manage`: connections the member made are disconnected
 *   (stored credentials deleted with every sync). The provider is not asked
 *   to revoke: a provider may revoke per outside account, which would end
 *   the same person's connection in another organisation
 *   (lib/integrations/disconnect.ts).
 * - `webhooks.manage`: endpoints the member answers for (created, pointed
 *   at a new URL, rotated the secret of, or turned back on after a pause)
 *   are paused, not deleted, with a reason the webhooks page shows; ones
 *   already off get the same reason. Whoever turns one back on answers for
 *   it from then on.
 * - `events.collaborators`: the member's unused co-organiser invites are
 *   revoked. Grants they already gave to other accounts are other people's
 *   access and are never deleted here: they are counted, shown for review
 *   (`loadCollaboratorGrantsForReview`) and the owners are told.
 * - `members.invite`: the member's unused invite links are revoked.
 * - `api.manage`: API clients belong to the organisation and keep working;
 *   active ones the member created are only counted for the owners.
 *
 * Every query carries the organisation id. Audit metadata holds counts,
 * provider names and webhook hosts only.
 */

/**
 * Options for every transaction that calls this module. Disconnecting a
 * connection deletes its syncs and, by cascade, one `IntegrationSyncRow` per
 * registration per sync; for large events that can outlast Prisma's default
 * 5-second interactive transaction, and a member who could not be removed
 * until someone disconnected by hand would be worse than a longer
 * transaction. Measured in tests/integration/departed-member-access.db.test.ts.
 */
export const MEMBERSHIP_CHANGE_TRANSACTION = INTEGRATION_DISCONNECT_TRANSACTION;

export type AccessLossReason = "removed" | "left" | "role_changed" | "account_deleted";

export type AccessLossSummary = {
  invitesRevoked: number;
  integrationsDisconnected: number;
  integrationSyncsStopped: number;
  webhooksPaused: number;
  /** Co-organiser grants the member gave that still stand and now need an owner's or admin's review. */
  coOrganiserGrantsToReview: number;
  /** Active API clients the member created; they keep working. */
  apiClientsKept: number;
};

export type MembershipEndSummary = AccessLossSummary & { coOrganiserGrantsRemoved: number; assistantConnectionsRevoked: number };

type Context = {
  organisationId: string;
  reason: AccessLossReason;
  /** Who caused the change; null for the account deletion scheduler. */
  actorUserId: string | null;
};

const orgScoped = (organisationId: string) => [{ event: { organisationId } }, { series: { organisationId } }];

async function disconnectIntegrationsOf(tx: Prisma.TransactionClient, ctx: Context, userIds: readonly string[]) {
  const connections = await tx.integrationConnection.findMany({
    where: { organisationId: ctx.organisationId, connectedByUserId: { in: [...userIds] } },
    select: { id: true, provider: true, _count: { select: { syncs: true } } },
    orderBy: { id: "asc" },
  });
  let disconnected = 0;
  let syncs = 0;
  for (const connection of connections) {
    const deleted = await deleteIntegrationConnection(tx, {
      organisationId: ctx.organisationId,
      connection: { id: connection.id, provider: connection.provider, syncCount: connection._count.syncs },
      actorUserId: ctx.actorUserId,
      // The credentials are deleted here; the provider is not asked to revoke (see above).
      metadata: { revoked: false, automatic: true, reason: `connector_${ctx.reason}` },
    });
    if (!deleted) continue;
    disconnected += 1;
    syncs += connection._count.syncs;
  }
  return { disconnected, syncs };
}

async function pauseWebhooksOf(tx: Prisma.TransactionClient, ctx: Context, userIds: readonly string[]) {
  // `createdByUserId` is the member who answers for the endpoint: its creator, or whoever last
  // pointed it somewhere, rotated its secret or turned it back on after a pause (app/actions/webhooks.ts).
  const endpoints = await tx.webhookEndpoint.findMany({
    where: { organisationId: ctx.organisationId, createdByUserId: { in: [...userIds] }, OR: [{ enabled: true }, { disabledReason: null }, { disabledReason: { not: WEBHOOK_CREATOR_LOST_ACCESS_REASON } }] },
    select: { id: true, url: true, enabled: true },
    orderBy: { id: "asc" },
  });
  const now = new Date();
  let paused = 0;
  for (const endpoint of endpoints) {
    if (!endpoint.enabled) {
      // Already off (switched off or auto-disabled): nothing stops, but it gets the same reason, so
      // turning it on later is a reviewed takeover too. Its deliveries and `disabledAt` are left alone.
      const marked = await tx.webhookEndpoint.updateMany({
        where: { id: endpoint.id, organisationId: ctx.organisationId, enabled: false },
        data: { disabledReason: WEBHOOK_CREATOR_LOST_ACCESS_REASON },
      });
      if (marked.count === 1) {
        await recordAuditEvent({
          action: "WEBHOOK_ENDPOINT_PAUSED",
          actorUserId: ctx.actorUserId,
          organisationId: ctx.organisationId,
          targetType: "WebhookEndpoint",
          targetId: endpoint.id,
          metadata: { host: webhookHostLabel(endpoint.url), automatic: true, alreadyOff: true, reason: `creator_${ctx.reason}` },
          client: tx,
        });
        continue;
      }
    }
    const updated = await tx.webhookEndpoint.updateMany({
      where: { id: endpoint.id, organisationId: ctx.organisationId, enabled: true },
      data: { enabled: false, disabledReason: WEBHOOK_CREATOR_LOST_ACCESS_REASON, disabledAt: now },
    });
    if (updated.count !== 1) continue;
    paused += 1;
    // As when a person switches an endpoint off: queued events stay in the log as failed, and Redeliver resends them.
    await tx.webhookDelivery.updateMany({
      where: { endpointId: endpoint.id, organisationId: ctx.organisationId, status: WebhookDeliveryStatus.PENDING },
      data: { status: WebhookDeliveryStatus.FAILED, lastError: "Endpoint paused" },
    });
    await recordAuditEvent({
      action: "WEBHOOK_ENDPOINT_PAUSED",
      actorUserId: ctx.actorUserId,
      organisationId: ctx.organisationId,
      targetType: "WebhookEndpoint",
      targetId: endpoint.id,
      metadata: { host: webhookHostLabel(endpoint.url), automatic: true, reason: `creator_${ctx.reason}` },
      client: tx,
    });
  }
  return paused;
}

/** Active API clients these members created, read from the audit trail (the client row records no creator). */
async function activeApiClientsCreatedBy(tx: Prisma.TransactionClient, organisationId: string, userIds: readonly string[]) {
  const created = await tx.auditEvent.findMany({
    where: { organisationId, action: "API_CLIENT_CREATED", targetType: "ApiClient", actorUserId: { in: [...userIds] }, targetId: { not: null } },
    select: { targetId: true },
    take: 500,
  });
  const ids = [...new Set(created.flatMap((row) => (row.targetId ? [row.targetId] : [])))];
  if (ids.length === 0) return 0;
  return tx.apiClient.count({ where: { id: { in: ids }, organisationId, status: ApiClientStatus.ACTIVE } });
}

async function notifyOwners(tx: Prisma.TransactionClient, ctx: Context, userIds: readonly string[], summary: AccessLossSummary) {
  if (summary.integrationsDisconnected + summary.webhooksPaused + summary.coOrganiserGrantsToReview + summary.apiClientsKept === 0) return;
  const owners = await tx.membership.findMany({
    where: { organisationId: ctx.organisationId, role: MembershipRole.OWNER, userId: { notIn: [...userIds] }, user: { deleteScheduledAt: null, email: { not: null } } },
    select: { userId: true, user: { select: { email: true } } },
    orderBy: { createdAt: "asc" },
    take: 20,
  });
  const notices: MemberAccessNoticePayload[] = owners.map((owner) => ({
    to: owner.user.email!,
    userId: owner.userId,
    organisationId: ctx.organisationId,
    reason: ctx.reason,
    integrationsDisconnected: summary.integrationsDisconnected,
    webhooksPaused: summary.webhooksPaused,
    coOrganiserGrantsToReview: summary.coOrganiserGrantsToReview,
    apiClientsKept: summary.apiClientsKept,
  }));
  await enqueueMemberAccessNotices(tx, notices);
}

async function cleanUpConnections(tx: Prisma.TransactionClient, ctx: Context, userIds: readonly string[], lost: ReadonlySet<OrgPermission>, invitesRevoked: number): Promise<AccessLossSummary> {
  const summary: AccessLossSummary = { invitesRevoked, integrationsDisconnected: 0, integrationSyncsStopped: 0, webhooksPaused: 0, coOrganiserGrantsToReview: 0, apiClientsKept: 0 };
  if (userIds.length === 0 || lost.size === 0) return summary;
  if (lost.has("integrations.manage")) {
    const { disconnected, syncs } = await disconnectIntegrationsOf(tx, ctx, userIds);
    summary.integrationsDisconnected = disconnected;
    summary.integrationSyncsStopped = syncs;
  }
  if (lost.has("webhooks.manage")) summary.webhooksPaused = await pauseWebhooksOf(tx, ctx, userIds);
  if (lost.has("events.collaborators")) {
    summary.coOrganiserGrantsToReview = await tx.eventCollaborator.count({ where: { grantedByUserId: { in: [...userIds] }, OR: orgScoped(ctx.organisationId) } });
  }
  if (lost.has("api.manage")) summary.apiClientsKept = await activeApiClientsCreatedBy(tx, ctx.organisationId, userIds);
  await notifyOwners(tx, ctx, userIds, summary);
  return summary;
}

/**
 * Members who stay in the organisation lost these permissions (a role
 * change, or an edit or archive of their custom role). Run inside the
 * transaction that changes the role, holding the member's row lock or the
 * custom role's.
 */
export async function cleanUpLostPermissions(
  tx: Prisma.TransactionClient,
  input: Context & { userIds: readonly string[]; lost: ReadonlySet<OrgPermission> | readonly OrgPermission[] },
): Promise<AccessLossSummary> {
  const lost = new Set(input.lost);
  const invitesRevoked = await revokeInvitesForLostPermissions(tx, input.organisationId, input.userIds, lost);
  return cleanUpConnections(tx, input, input.userIds, lost, invitesRevoked);
}

/**
 * Permissions with a clean-up rule that a member can't hold through a custom
 * role (`grantable: false`), so a diff of grantable permissions never shows
 * them lost. `webhooks.manage` was grantable until 2026-12-29: a member who
 * still answers for an endpoint from then (or from an earlier admin role
 * whose clean-up predates it) loses it whenever a change leaves them without
 * it. `after` is the person's effective set once the change is made.
 */
export function lostAfterChange(lost: Iterable<OrgPermission>, after: ReadonlySet<OrgPermission>): Set<OrgPermission> {
  const result = new Set(lost);
  if (!after.has("webhooks.manage")) result.add("webhooks.manage");
  return result;
}

/**
 * Send-time check (lib/webhooks/delivery.ts): an endpoint whose recorded
 * creator no longer holds `webhooks.manage` in its organisation is paused
 * through the same rule as a role change (`creator_lost_access`, audited,
 * owners told) instead of delivering. Covers endpoints a custom-role holder
 * created while the permission was grantable. True when the endpoint must
 * not deliver now. Endpoints with no recorded creator are left alone.
 */
export async function pauseEndpointIfCreatorLostAccess(endpoint: { id: string; organisationId: string; createdByUserId: string | null }): Promise<boolean> {
  const creatorId = endpoint.createdByUserId;
  if (!creatorId) return false;
  const key = { userId_organisationId: { userId: creatorId, organisationId: endpoint.organisationId } };
  // The usual case answers from one read, without a transaction.
  const current = await prisma.membership.findUnique({ where: key, include: { customRole: CUSTOM_ROLE_GRANT_SELECT } });
  if (hasOrgPermission(current, "webhooks.manage")) return false;
  return prisma.$transaction(async (tx) => {
    // Under the creator's row lock, like role changes and removal.
    if (await memberStillHolds(tx, creatorId, endpoint.organisationId, "webhooks.manage")) return false;
    const stillTheirs = await tx.webhookEndpoint.findFirst({ where: { id: endpoint.id, organisationId: endpoint.organisationId, createdByUserId: creatorId }, select: { id: true } });
    if (!stillTheirs) return false;
    const member = await tx.membership.findUnique({ where: key, select: { id: true } });
    await cleanUpLostPermissions(tx, { organisationId: endpoint.organisationId, userIds: [creatorId], lost: ["webhooks.manage"], reason: member ? "role_changed" : "removed", actorUserId: null });
    return true;
  }, MEMBERSHIP_CHANGE_TRANSACTION);
}

/**
 * The membership is gone (removed, left, or the account is being deleted):
 * all the person's access to the organisation ends, with everything above.
 * Run inside the transaction that deletes the membership, after taking the
 * person's row lock.
 */
export async function endMembershipAccess(
  tx: Prisma.TransactionClient,
  input: Context & { user: { id: string; email: string | null } },
): Promise<MembershipEndSummary> {
  // Invite links and co-organiser invites the person created stop working with them.
  const revoked = await revokeInvitesCreatedBy(tx, input.organisationId, input.user.id);
  // Their own co-organiser grants here end too, with unused invites addressed to them (docs/PERMISSIONS.md).
  const access = await removeCoOrganiserAccess(tx, input.organisationId, input.user);
  // Their AI assistants here stop, and do not come back if they rejoin (docs/MCP.md).
  const assistantConnectionsRevoked = await revokeMcpGrantsForMembership(tx, input.organisationId, input.user.id);
  const invitesRevoked = revoked.organisationInvites + revoked.collaboratorInvites + access.invitesRevoked;
  const summary = await cleanUpConnections(tx, input, [input.user.id], new Set(ORG_PERMISSIONS), invitesRevoked);
  return { ...summary, coOrganiserGrantsRemoved: access.grantsRemoved, assistantConnectionsRevoked };
}

/** The counts for the membership's own audit event. */
export function accessLossAuditMetadata(summary: AccessLossSummary): Record<string, number> {
  return {
    invitesRevoked: summary.invitesRevoked,
    integrationsDisconnected: summary.integrationsDisconnected,
    integrationSyncsStopped: summary.integrationSyncsStopped,
    webhooksPaused: summary.webhooksPaused,
    coOrganiserGrantsToReview: summary.coOrganiserGrantsToReview,
    apiClientsKept: summary.apiClientsKept,
  };
}

/** Only the counts that are not zero, for audit events that list them optionally. */
export function nonZeroAccessLossMetadata(summary: AccessLossSummary): Record<string, number> {
  return Object.fromEntries(Object.entries(accessLossAuditMetadata(summary)).filter(([, value]) => value > 0));
}

export type CollaboratorGrantForReview = {
  id: string;
  eventId: string | null;
  eventSeriesId: string | null;
  title: string;
  permissions: string[];
  user: { name: string | null; email: string | null };
};

/**
 * Co-organiser grants of this organisation given by someone who no longer
 * holds `events.collaborators` here (removed, left, demoted, or their
 * account is gone). Computed on read from `EventCollaborator.grantedByUserId`,
 * so a grant leaves the list when an owner or admin confirms it, changes it
 * or removes it, and when its giver holds the permission again. Grants with
 * no recorded giver (made before this was recorded) are never listed.
 */
export async function loadCollaboratorGrantsForReview(client: Prisma.TransactionClient, organisationId: string, options: { eventId?: string; take?: number } = {}): Promise<CollaboratorGrantForReview[]> {
  const grants = await client.eventCollaborator.findMany({
    where: {
      grantedByUserId: { not: null },
      ...(options.eventId ? { eventId: options.eventId, event: { organisationId } } : { OR: orgScoped(organisationId) }),
    },
    select: {
      id: true,
      eventId: true,
      eventSeriesId: true,
      permissions: true,
      grantedByUserId: true,
      user: { select: { name: true, email: true } },
      event: { select: { title: true } },
      series: { select: { title: true } },
    },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  if (grants.length === 0) return [];
  const giverIds = [...new Set(grants.map((grant) => grant.grantedByUserId!))];
  const memberships = await client.membership.findMany({
    where: { organisationId, userId: { in: giverIds } },
    select: { userId: true, role: true, organisationId: true, customRole: CUSTOM_ROLE_GRANT_SELECT },
  });
  const stillManaging = new Set(memberships.filter((membership) => hasOrgPermission(membership, "events.collaborators")).map((membership) => membership.userId));
  return grants
    .filter((grant) => !stillManaging.has(grant.grantedByUserId!))
    .slice(0, options.take ?? 500)
    .map((grant) => ({
      id: grant.id,
      eventId: grant.eventId,
      eventSeriesId: grant.eventSeriesId,
      title: grant.event?.title ?? grant.series?.title ?? "",
      permissions: grant.permissions,
      user: grant.user,
    }));
}
