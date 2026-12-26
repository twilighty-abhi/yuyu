import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { revokeUserMobileSessions } from "@/lib/mobileAuth";
import { revokePersonalCalendarFeed } from "@/lib/core/calendarFeeds";
import { revokeMcpGrantsForUser } from "@/lib/core/mcpConnections";

/**
 * Ends every user-bound credential inside the caller's transaction: adapter
 * sessions, mobile app sessions, the personal calendar feed link and
 * connected AI assistants (MCP OAuth grants, docs/MCP.md). Every
 * "sign out everywhere" path (sign out everywhere, account deletion, email
 * change) calls this, so a new kind of user-bound credential is revoked in one
 * place. The caller bumps `sessionVersion` (which invalidates web JWTs) and
 * holds the `User` row lock.
 */
export async function revokeUserBoundCredentials(tx: Prisma.TransactionClient, userId: string) {
  await tx.session.deleteMany({ where: { userId } });
  await revokeUserMobileSessions(tx, userId);
  await revokePersonalCalendarFeed(tx, userId);
  await revokeMcpGrantsForUser(tx, userId);
}

/**
 * "Sign out everywhere": bump the session version (invalidating every web JWT
 * and mobile session), drop pending MFA setup, end every user-bound credential
 * (revokeUserBoundCredentials) and audit. Callers own authentication,
 * recent-auth and rate-limit checks.
 */
export async function revokeAllSessionsForUser(userId: string) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    await tx.user.update({ where: { id: userId }, data: { sessionVersion: { increment: 1 } } });
    await tx.verificationToken.deleteMany({ where: { identifier: `mfa:${userId}` } });
    await revokeUserBoundCredentials(tx, userId);
    await tx.auditEvent.create({ data: { action: "SESSIONS_REVOKED", actorUserId: userId, targetType: "User", targetId: userId } });
  });
}
