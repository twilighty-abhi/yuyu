import "server-only";

import { EmailSuppressionReason, OutboxStatus, WebhookDeliveryStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sweepOrphanUploads } from "@/lib/uploadCleanup";
import { purgePushData } from "@/lib/push/worker";
import { REFRESH_TOKEN_TTL_MS } from "@/lib/mobile/tokens";
import { mcpUsageCutoff } from "@/lib/mcp/usage";
import { purgeMcpOAuthData } from "@/lib/mcp/oauth/cleanup";
import { SEND_RECORD_KEEP_DAYS } from "@/lib/core/bounceMailboxReports";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Soft bounces count for seven days (docs/EMAIL_BOUNCES.md). */
const SOFT_BOUNCE_KEEP_MS = 7 * DAY_MS;
/** Daily delivery counts back the super-admin Email page's rates (up to 30 days shown). */
const DELIVERY_DAYS_KEEP = 90;
/** A repeated report of a bounce or complaint arrives within days (provider retries); receipts are kept for 30. */
const FEEDBACK_RECEIPT_KEEP_MS = 30 * DAY_MS;

/**
 * Bounce records that no longer do anything (docs/EMAIL_BOUNCES.md): soft
 * bounces older than the seven-day count, soft-bounce suppressions that have
 * ended, daily delivery counts older than 90 days, the bounce mailbox's
 * send records older than 30 days and report receipts older than 30 days.
 * Hard-bounce, complaint and manual suppressions stay until a super-admin
 * removes them.
 */
export async function purgeExpiredBounceRecords(now = new Date()) {
  const oldestDay = new Date(`${new Date(now.getTime() - DELIVERY_DAYS_KEEP * DAY_MS).toISOString().slice(0, 10)}T00:00:00.000Z`);
  const [softBounces, suppressions, deliveryDays, sendRecords, feedbackReceipts] = await prisma.$transaction([
    prisma.emailSoftBounce.deleteMany({ where: { occurredAt: { lt: new Date(now.getTime() - SOFT_BOUNCE_KEEP_MS) } } }),
    prisma.emailSuppression.deleteMany({ where: { reason: EmailSuppressionReason.SOFT_BOUNCE, expiresAt: { lte: now } } }),
    prisma.emailDeliveryDay.deleteMany({ where: { day: { lt: oldestDay } } }),
    prisma.emailSendRecord.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - SEND_RECORD_KEEP_DAYS * DAY_MS) } } }),
    prisma.emailFeedbackReceipt.deleteMany({ where: { receivedAt: { lt: new Date(now.getTime() - FEEDBACK_RECEIPT_KEEP_MS) } } }),
  ]);
  return softBounces.count + suppressions.count + deliveryDays.count + sendRecords.count + feedbackReceipts.count;
}

/** Remove expired operational records without deleting business/audit data. */
export async function purgeExpiredOperationalData(now = new Date()) {
  const outboxRetentionDays = Math.min(
    Math.max(Number(process.env.OUTBOX_RETENTION_DAYS || 30), 1),
    365,
  );
  const sentBefore = new Date(now.getTime() - outboxRetentionDays * DAY_MS);
  const webhookBefore = new Date(now.getTime() - 30 * DAY_MS);
  const walletBefore = new Date(now.getTime() - 30 * DAY_MS);
  const [tokens, sessions, organisationInvites, collaboratorInvites, undoSnapshots, sentMessages, failedMessages, mobileRefreshTokens, mobileSessions, webhookDeliveries, walletPasses, unconfirmedFollows, apiIdempotencyKeys, mcpUsageDays] = await prisma.$transaction([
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
    // Follow requests nobody confirmed (docs/FOLLOWERS.md): gone once the link expires.
    prisma.organisationFollower.deleteMany({ where: { confirmedAt: null, confirmExpiresAt: { lt: now } } }),
    // Machine API idempotency keys (docs/API.md#idempotency): 24 hours after the first request.
    prisma.apiIdempotencyKey.deleteMany({ where: { expiresAt: { lt: now } } }),
    // Daily MCP call counts (docs/MCP.md): the settings page shows 30 days; kept 90.
    prisma.mcpUsageDay.deleteMany({ where: { day: { lt: mcpUsageCutoff(now) } } }),
  ]);
  // Ended bounce records (never fails the pass).
  const bounceRecords = await purgeExpiredBounceRecords(now).catch(() => {
    console.error("[retention] expired bounce records could not be removed");
    return 0;
  });
  // Push notifications (docs/PUSH_NOTIFICATIONS.md): the 7-day log, rows that
  // expired unsent, ticket-page devices a week after their event and account
  // devices stale for 30 days after a session change (never fails the pass).
  const push = await purgePushData(now).catch(() => {
    console.error("[retention] push notification clean-up failed");
    return { pushMessages: 0, ticketPushDevices: 0, stalePushDevices: 0 };
  });
  // MCP OAuth codes, ended grants and unused client registrations (never fails the pass).
  const mcpOAuth = await purgeMcpOAuthData(now).catch(() => {
    console.error("[retention] MCP OAuth clean-up failed");
    return { mcpOAuthCodes: 0, mcpOAuthGrants: 0, mcpOAuthClients: 0 };
  });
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
    bounceRecords,
    unconfirmedFollows: unconfirmedFollows.count,
    ...push,
    apiIdempotencyKeys: apiIdempotencyKeys.count,
    mcpUsageDays: mcpUsageDays.count,
    ...mcpOAuth,
    orphanUploads,
  };
}
