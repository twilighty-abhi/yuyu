import "server-only";

import crypto from "node:crypto";
import { prisma } from "@/lib/db";
import { CUSTOM_ROLE_GRANT_SELECT, orgPermissionsFor } from "@/lib/permissionCatalogue";
import { effectiveMcpScopes } from "@/lib/mcp/oauth/scopes";
import { hashMcpOAuthValue, isMcpAccessUsable, parseMcpAccessToken } from "@/lib/mcp/oauth/tokens";

/*
 * MCP OAuth access tokens on POST /api/mcp (docs/MCP.md). The token is
 * looked up with its grant, the account and the membership on every
 * request, so revoking the grant, signing out everywhere, removing the
 * member or changing their role applies to the very next call. The scopes
 * a request may use are the grant's scopes intersected with what the
 * member's current organisation permissions allow (lib/mcp/oauth/scopes.ts).
 */

export type McpOAuthAuthContext = {
  grantId: string;
  userId: string;
  organisationId: string;
  /** Granted scopes the member's permissions allow right now; empty without mcp:use. */
  scopes: ReadonlySet<string>;
  lastUsedAt: Date | null;
};

/** Null for an unknown, expired or revoked token, a stale session version, or a member no longer in the organisation. */
export async function authenticateMcpAccessToken(authorization: string | null, now = new Date()): Promise<McpOAuthAuthContext | null> {
  const token = parseMcpAccessToken(authorization);
  if (!token) return null;
  const grant = await prisma.mcpOAuthGrant.findUnique({
    where: { accessTokenHash: hashMcpOAuthValue(token) },
    select: {
      id: true, userId: true, organisationId: true, scopes: true, revokedAt: true, endsAt: true,
      accessExpiresAt: true, refreshExpiresAt: true, sessionVersion: true, lastUsedAt: true,
      user: { select: { sessionVersion: true } },
    },
  });
  if (!grant || !isMcpAccessUsable(grant, grant.user.sessionVersion, now)) return null;
  const membership = await prisma.membership.findUnique({
    where: { userId_organisationId: { userId: grant.userId, organisationId: grant.organisationId } },
    select: { role: true, organisationId: true, customRole: CUSTOM_ROLE_GRANT_SELECT },
  });
  if (!membership) return null;
  return {
    grantId: grant.id,
    userId: grant.userId,
    organisationId: grant.organisationId,
    scopes: effectiveMcpScopes(grant.scopes, orgPermissionsFor(membership)),
    lastUsedAt: grant.lastUsedAt,
  };
}

const LAST_USED_THROTTLE_MS = 5 * 60_000;

/** Records recent use for the connected-apps lists, at most every five minutes. Best effort. */
export async function touchMcpGrant(grantId: string, previous: Date | null, now = new Date()) {
  const staleBefore = new Date(now.getTime() - LAST_USED_THROTTLE_MS);
  if (previous && previous > staleBefore) return;
  await prisma.mcpOAuthGrant.updateMany({
    where: { id: grantId, revokedAt: null, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: staleBefore } }] },
    data: { lastUsedAt: now },
  });
}

/**
 * The rate-limit subject for a person's assistants: one bucket per member
 * across all their grants (so connecting the same assistant twice does not
 * double the budget), as a digest so Redis keys never carry the user id.
 */
export function mcpUserRateLimitKey(userId: string): string {
  const subject = crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
  return `mcp-user:${subject}`;
}
