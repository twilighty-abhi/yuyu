import "server-only";

import { prisma } from "@/lib/db";

/*
 * Hourly clean-up of MCP OAuth data (docs/MCP.md, "Clean-up"), run by the
 * retention pass (lib/retention.ts):
 *
 * - authorization codes a day after they expire (used or not);
 * - grants once they can never be refreshed again (refresh expiry or the
 *   grant's end), and revoked grants after 30 days, kept briefly for
 *   support; their refresh-token history goes with them (cascade);
 * - client registrations nobody uses: never used within three hours of
 *   registering (an assistant consents within minutes; registration is
 *   open, so unused rows must not pile up), or unused for 90 days, and in both cases holding no grant
 *   and no code. Their grants and codes are gone first, so a deleted
 *   registration never ends a working connection.
 */

const DAY_MS = 24 * 60 * 60_000;
export const MCP_OAUTH_REVOKED_GRANT_DAYS = 30;
export const MCP_OAUTH_UNUSED_CLIENT_DAYS = 90;
export const MCP_OAUTH_NEVER_USED_CLIENT_HOURS = 3;

export async function purgeMcpOAuthData(now = new Date()) {
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const [codes, grants] = await prisma.$transaction([
    prisma.mcpOAuthAuthorizationCode.deleteMany({ where: { expiresAt: { lt: dayAgo } } }),
    prisma.mcpOAuthGrant.deleteMany({
      where: {
        OR: [
          { refreshExpiresAt: { lt: now } },
          { endsAt: { lt: now } },
          { revokedAt: { lt: new Date(now.getTime() - MCP_OAUTH_REVOKED_GRANT_DAYS * DAY_MS) } },
        ],
      },
    }),
  ]);
  const clients = await prisma.mcpOAuthClient.deleteMany({
    where: {
      grants: { none: {} },
      authorizationCodes: { none: {} },
      OR: [
        { lastUsedAt: null, createdAt: { lt: new Date(now.getTime() - MCP_OAUTH_NEVER_USED_CLIENT_HOURS * 60 * 60_000) } },
        { lastUsedAt: { lt: new Date(now.getTime() - MCP_OAUTH_UNUSED_CLIENT_DAYS * DAY_MS) } },
      ],
    },
  });
  return { mcpOAuthCodes: codes.count, mcpOAuthGrants: grants.count, mcpOAuthClients: clients.count };
}
