import "server-only";

import { OutboxStatus, WebhookDeliveryStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sweepOrphanUploads } from "@/lib/uploadCleanup";
import { REFRESH_TOKEN_TTL_MS } from "@/lib/mobile/tokens";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Remove expired operational records without deleting business/audit data. */
export async function purgeExpiredOperationalData(now = new Date()) {
  const outboxRetentionDays = Math.min(
    Math.max(Number(process.env.OUTBOX_RETENTION_DAYS || 30), 1),
    365,
  );
  const sentBefore = new Date(now.getTime() - outboxRetentionDays * DAY_MS);
  const webhookBefore = new Date(now.getTime() - 30 * DAY_MS);
  const walletBefore = new Date(now.getTime() - 30 * DAY_MS);
  const [tokens, sessions, organisationInvites, collaboratorInvites, undoSnapshots, sentMessages, failedMessages, mobileRefreshTokens, mobileSessions, webhookDeliveries, walletPasses] = await prisma.$transaction([
    prisma.verificationToken.deleteMany({ where: { expires: { lt: now } } }),
    prisma.session.deleteMany({ where: { expires: { lt: now } } }),
    prisma.organisationInvite.deleteMany({ where: { usedAt: null, expiresAt: { lt: now } } }),
    prisma.eventCollaboratorInvite.deleteMany({ where: { usedAt: null, expiresAt: { lt: now } } }),
    prisma.rsvpDeletionUndo.deleteMany({ where: { expiresAt: { lt: now } } }),
    prisma.outboxMessage.deleteMany({
      where: { status: OutboxStatus.SENT, sentAt: { lt: sentBefore } },
    }),
    prisma.outboxMessage.deleteMany({
      where: { status: OutboxStatus.FAILED, createdAt: { lt: sentBefore } },
    }),
    // Rotated refresh-token digests matter only while their session can still
    // be refreshed. Drop them as soon as it is revoked or expired; whatever
    // is left goes with the session row below (cascade). An active session
    // adds one row per refresh (about every 15 minutes of use), so rows
    // rotated away longer ago than a refresh token lives are dropped too:
    // that token had expired on its own, and a replay of it is refused as
    // invalid rather than revoking the session.
    prisma.mobileRefreshTokenHistory.deleteMany({
      where: { OR: [
        { session: { OR: [{ revokedAt: { not: null } }, { refreshExpiresAt: { lt: now } }] } },
        { rotatedAt: { lt: new Date(now.getTime() - REFRESH_TOKEN_TTL_MS) } },
      ] },
    }),
    // Mobile sessions hold only token digests; drop them once they can never
    // be refreshed again, keeping revoked rows briefly for support.
    prisma.mobileSession.deleteMany({
      where: { OR: [{ refreshExpiresAt: { lt: now } }, { revokedAt: { lt: new Date(now.getTime() - 30 * DAY_MS) } }] },
    }),
    // Organisation webhook delivery log: 30 days. Retries finish within about
    // a day, so only rows still under a worker lease are kept.
    prisma.webhookDelivery.deleteMany({
      where: { createdAt: { lt: webhookBefore }, status: { not: WebhookDeliveryStatus.PROCESSING } },
    }),
    // Live wallet passes (docs/WALLET_PASSES.md): 30 days after the event
    // ends, with their token digests and device registrations (cascade).
    // Wallet stops asking for updates; the copy on the phone stays as it is.
    prisma.walletPass.deleteMany({ where: { endsAt: { lt: walletBefore } } }),
  ]);
  // Uploads nothing uses, more than a day old (hourly; never fails the pass).
  const orphanUploads = await sweepOrphanUploads(now).catch(() => {
    console.error("[retention] the unused-upload sweep failed");
    return 0;
  });
  return {
    verificationTokens: tokens.count,
    expiredSessions: sessions.count,
    unusedOrganisationInvites: organisationInvites.count,
    unusedCollaboratorInvites: collaboratorInvites.count,
    undoSnapshots: undoSnapshots.count,
    sentOutboxMessages: sentMessages.count,
    failedOutboxMessages: failedMessages.count,
    mobileRefreshTokens: mobileRefreshTokens.count,
    mobileSessions: mobileSessions.count,
    webhookDeliveries: webhookDeliveries.count,
    walletPasses: walletPasses.count,
    orphanUploads,
  };
}
