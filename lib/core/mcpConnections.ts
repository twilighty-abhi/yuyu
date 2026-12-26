import "server-only";

import type { Prisma } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { CUSTOM_ROLE_GRANT_SELECT, hasOrgPermission } from "@/lib/permissionCatalogue";
import { normaliseMcpOAuthScopes, type McpOAuthScope } from "@/lib/mcp/oauth/scopes";

/*
 * Connected AI assistants (MCP OAuth grants, docs/MCP.md "Connected apps"):
 * the member's own list in Account → Connected apps, the organisation's list
 * on Settings → AI assistants (MCP), and revoking from either. Revocation
 * applies to the next MCP request: the access token is looked up with its
 * grant every time.
 *
 * Grants also end with the access behind them: removing a member or a
 * member leaving revokes their grants in that organisation
 * (revokeMcpGrantsForMembership), and "sign out everywhere", a password
 * reset or change, turning MFA on or off, an email change and account
 * deletion revoke all of a person's grants (revokeMcpGrantsForUser, called
 * directly or from revokeUserBoundCredentials). The lists also skip a grant
 * whose sessionVersion is no longer the account's, since such a grant can no
 * longer authenticate (lib/core/mcpOAuth.ts).
 */

/** At most this many connections are listed on one page. */
export const MCP_CONNECTIONS_LIST_LIMIT = 100;

/** A grant that still works: not revoked, refreshable and before its end. */
function activeGrantWhere(now: Date): Prisma.McpOAuthGrantWhereInput {
  return { revokedAt: null, endsAt: { gt: now }, refreshExpiresAt: { gt: now } };
}

export type OwnMcpConnection = {
  id: string;
  clientName: string;
  clientUri: string | null;
  organisation: { name: string; slug: string };
  scopes: McpOAuthScope[];
  connectedAt: Date;
  lastUsedAt: Date | null;
};

/** Account → Connected apps: the signed-in person's working grants, newest first. */
export async function listOwnMcpConnections(userId: string, now = new Date()): Promise<OwnMcpConnection[]> {
  const grants = await prisma.mcpOAuthGrant.findMany({
    where: { userId, ...activeGrantWhere(now) },
    orderBy: { createdAt: "desc" },
    take: MCP_CONNECTIONS_LIST_LIMIT,
    select: {
      id: true, scopes: true, createdAt: true, lastUsedAt: true, sessionVersion: true,
      client: { select: { clientName: true, clientUri: true } },
      organisation: { select: { name: true, slug: true } },
      user: { select: { sessionVersion: true } },
    },
  });
  return grants.filter((grant) => grant.sessionVersion === grant.user.sessionVersion).map((grant) => ({
    id: grant.id,
    clientName: grant.client.clientName,
    clientUri: grant.client.clientUri,
    organisation: grant.organisation,
    scopes: normaliseMcpOAuthScopes(grant.scopes),
    connectedAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt,
  }));
}

export type OrganisationMcpConnection = {
  id: string;
  clientName: string;
  member: { name: string | null; email: string | null };
  scopes: McpOAuthScope[];
  connectedAt: Date;
  lastUsedAt: Date | null;
};

/**
 * Settings → AI assistants (MCP): the organisation's working grants. The
 * caller has checked `mcp.manage`. Names and email addresses of members
 * only: the organisation already shows them on its member list.
 */
export async function listOrganisationMcpConnections(organisationId: string, now = new Date()): Promise<OrganisationMcpConnection[]> {
  const grants = await prisma.mcpOAuthGrant.findMany({
    where: { organisationId, ...activeGrantWhere(now) },
    orderBy: { createdAt: "desc" },
    take: MCP_CONNECTIONS_LIST_LIMIT,
    select: {
      id: true, scopes: true, createdAt: true, lastUsedAt: true, sessionVersion: true,
      client: { select: { clientName: true } },
      user: { select: { name: true, email: true, sessionVersion: true } },
    },
  });
  return grants.filter((grant) => grant.sessionVersion === grant.user.sessionVersion).map((grant) => ({
    id: grant.id,
    clientName: grant.client.clientName,
    member: { name: grant.user.name, email: grant.user.email },
    scopes: normaliseMcpOAuthScopes(grant.scopes),
    connectedAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt,
  }));
}

const grantIdSchema = z.string().trim().min(1).max(64);

export type RevokeConnectionResult = { ok: true } | { ok: false; error: string };

export const CONNECTION_NOT_FOUND = "That connection was not found, or it has already ended.";
export const CONNECTION_REFUSAL = "Only the organisation owner can disconnect members' assistants.";

/** The signed-in person disconnects one of their own assistants. */
export async function revokeOwnMcpConnection(userId: string, grantId: unknown, now = new Date()): Promise<RevokeConnectionResult> {
  const parsed = grantIdSchema.safeParse(grantId);
  if (!parsed.success) return { ok: false, error: CONNECTION_NOT_FOUND };
  return prisma.$transaction(async (tx) => {
    const grant = await tx.mcpOAuthGrant.findFirst({ where: { id: parsed.data, userId, revokedAt: null }, select: { id: true, organisationId: true } });
    if (!grant) return { ok: false as const, error: CONNECTION_NOT_FOUND };
    const revoked = await tx.mcpOAuthGrant.updateMany({ where: { id: grant.id, userId, revokedAt: null }, data: { revokedAt: now, revokedReason: "user" } });
    if (revoked.count !== 1) return { ok: false as const, error: CONNECTION_NOT_FOUND };
    await recordAuditEvent({
      action: "MCP_CONNECTOR_REVOKED",
      actorUserId: userId,
      organisationId: grant.organisationId,
      targetType: "McpOAuthGrant",
      targetId: grant.id,
      metadata: { by: "self" },
      client: tx,
    });
    return { ok: true as const };
  });
}

/**
 * The owner (`mcp.manage`) disconnects a member's assistant in their
 * organisation. A grant in another organisation is answered as not found.
 */
export async function revokeOrganisationMcpConnection(ctx: { organisationId: string; actorUserId: string }, grantId: unknown, now = new Date()): Promise<RevokeConnectionResult> {
  // Read here rather than through lib/permissions, which loads Auth.js: this
  // module is also reached from revokeUserBoundCredentials.
  const membership = await prisma.membership.findUnique({
    where: { userId_organisationId: { userId: ctx.actorUserId, organisationId: ctx.organisationId } },
    select: { role: true, organisationId: true, customRole: CUSTOM_ROLE_GRANT_SELECT },
  });
  if (!hasOrgPermission(membership, "mcp.manage")) return { ok: false, error: CONNECTION_REFUSAL };
  const parsed = grantIdSchema.safeParse(grantId);
  if (!parsed.success) return { ok: false, error: CONNECTION_NOT_FOUND };
  return prisma.$transaction(async (tx) => {
    const grant = await tx.mcpOAuthGrant.findFirst({ where: { id: parsed.data, organisationId: ctx.organisationId, revokedAt: null }, select: { id: true, userId: true } });
    if (!grant) return { ok: false as const, error: CONNECTION_NOT_FOUND };
    const revoked = await tx.mcpOAuthGrant.updateMany({ where: { id: grant.id, organisationId: ctx.organisationId, revokedAt: null }, data: { revokedAt: now, revokedReason: "owner" } });
    if (revoked.count !== 1) return { ok: false as const, error: CONNECTION_NOT_FOUND };
    await recordAuditEvent({
      // Its own action, so the owner's Recent security activity does not list another member's assistant.
      action: "MCP_CONNECTOR_REVOKED_BY_OWNER",
      actorUserId: ctx.actorUserId,
      organisationId: ctx.organisationId,
      targetType: "McpOAuthGrant",
      targetId: grant.id,
      metadata: { ownConnection: grant.userId === ctx.actorUserId },
      client: tx,
    });
    return { ok: true as const };
  });
}

/**
 * Inside a member removal or a member leaving: their assistants in that
 * organisation stop at once and do not return if they rejoin. Returns how
 * many were revoked (for the caller's audit counts).
 */
export async function revokeMcpGrantsForMembership(tx: Prisma.TransactionClient, organisationId: string, userId: string, now = new Date()): Promise<number> {
  const revoked = await tx.mcpOAuthGrant.updateMany({ where: { organisationId, userId, revokedAt: null }, data: { revokedAt: now, revokedReason: "membership" } });
  return revoked.count;
}

/** Inside every "sign out everywhere" path (revokeUserBoundCredentials): all of the person's assistants stop. */
export async function revokeMcpGrantsForUser(tx: Prisma.TransactionClient, userId: string, now = new Date()): Promise<number> {
  const [revoked] = await Promise.all([
    tx.mcpOAuthGrant.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now, revokedReason: "signout" } }),
    // Codes not yet exchanged are worthless too (they also carry the old sessionVersion).
    tx.mcpOAuthAuthorizationCode.deleteMany({ where: { userId, usedAt: null } }),
  ]);
  return revoked.count;
}
