import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxStatus } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  verification: vi.fn(),
  session: vi.fn(),
  orgInvite: vi.fn(),
  collaboratorInvite: vi.fn(),
  undo: vi.fn(),
  outbox: vi.fn(),
  mobileSession: vi.fn(),
  mobileRefreshTokenHistory: vi.fn(),
  webhookDelivery: vi.fn(),
  walletPass: vi.fn(),
  emailSoftBounce: vi.fn(),
  emailSuppression: vi.fn(),
  emailDeliveryDay: vi.fn(),
  emailSendRecord: vi.fn(),
  emailFeedbackReceipt: vi.fn(),
  follower: vi.fn(),
  apiIdempotencyKey: vi.fn(),
  mcpUsageDay: vi.fn(),
  mcpOAuthCode: vi.fn(),
  mcpOAuthGrant: vi.fn(),
  mcpOAuthClient: vi.fn(),
  sweep: vi.fn(),
  pushPurge: vi.fn(),
}));

vi.mock("@/lib/uploadCleanup", () => ({ sweepOrphanUploads: mocks.sweep }));
vi.mock("@/lib/push/worker", () => ({ purgePushData: mocks.pushPurge }));

vi.mock("@/lib/db", () => ({ prisma: {
  $transaction: mocks.transaction,
  verificationToken: { deleteMany: mocks.verification },
  session: { deleteMany: mocks.session },
  organisationInvite: { deleteMany: mocks.orgInvite },
  eventCollaboratorInvite: { deleteMany: mocks.collaboratorInvite },
  rsvpDeletionUndo: { deleteMany: mocks.undo },
  outboxMessage: { deleteMany: mocks.outbox },
  mobileSession: { deleteMany: mocks.mobileSession },
  mobileRefreshTokenHistory: { deleteMany: mocks.mobileRefreshTokenHistory },
  webhookDelivery: { deleteMany: mocks.webhookDelivery },
  walletPass: { deleteMany: mocks.walletPass },
  emailSoftBounce: { deleteMany: mocks.emailSoftBounce },
  emailSuppression: { deleteMany: mocks.emailSuppression },
  emailDeliveryDay: { deleteMany: mocks.emailDeliveryDay },
  emailSendRecord: { deleteMany: mocks.emailSendRecord },
  emailFeedbackReceipt: { deleteMany: mocks.emailFeedbackReceipt },
  organisationFollower: { deleteMany: mocks.follower },
  apiIdempotencyKey: { deleteMany: mocks.apiIdempotencyKey },
  mcpUsageDay: { deleteMany: mocks.mcpUsageDay },
  mcpOAuthAuthorizationCode: { deleteMany: mocks.mcpOAuthCode },
  mcpOAuthGrant: { deleteMany: mocks.mcpOAuthGrant },
  mcpOAuthClient: { deleteMany: mocks.mcpOAuthClient },
} }));

import { purgeExpiredOperationalData } from "@/lib/retention";

const previousRetention = process.env.OUTBOX_RETENTION_DAYS;

describe("operational retention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OUTBOX_RETENTION_DAYS = "30";
    for (const mock of [mocks.verification, mocks.session, mocks.orgInvite, mocks.collaboratorInvite, mocks.undo, mocks.outbox, mocks.mobileSession, mocks.mobileRefreshTokenHistory, mocks.webhookDelivery, mocks.walletPass, mocks.emailSoftBounce, mocks.emailSuppression, mocks.emailDeliveryDay, mocks.emailSendRecord, mocks.emailFeedbackReceipt, mocks.follower, mocks.apiIdempotencyKey, mocks.mcpUsageDay, mocks.mcpOAuthCode, mocks.mcpOAuthGrant, mocks.mcpOAuthClient]) {
      mock.mockResolvedValue({ count: 1 });
    }
    mocks.transaction.mockImplementation((operations: Array<Promise<unknown>>) => Promise.all(operations));
    mocks.sweep.mockResolvedValue(2);
    mocks.pushPurge.mockResolvedValue({ pushMessages: 3, ticketPushDevices: 1, stalePushDevices: 2 });
  });

  afterEach(() => {
    if (previousRetention === undefined) delete process.env.OUTBOX_RETENTION_DAYS;
    else process.env.OUTBOX_RETENTION_DAYS = previousRetention;
  });

  it("purges expired capabilities/sessions and both sent and failed queue history", async () => {
    const now = new Date("2030-03-01T00:00:00.000Z");
    await expect(purgeExpiredOperationalData(now)).resolves.toEqual({
      verificationTokens: 1,
      expiredSessions: 1,
      unusedOrganisationInvites: 1,
      unusedCollaboratorInvites: 1,
      undoSnapshots: 1,
      sentOutboxMessages: 1,
      failedOutboxMessages: 1,
      mobileRefreshTokens: 1,
      mobileSessions: 1,
      webhookDeliveries: 1,
      walletPasses: 1,
      bounceRecords: 5,
      unconfirmedFollows: 1,
      pushMessages: 3,
      ticketPushDevices: 1,
      stalePushDevices: 2,
      apiIdempotencyKeys: 1,
      mcpUsageDays: 1,
      mcpOAuthCodes: 1,
      mcpOAuthGrants: 1,
      mcpOAuthClients: 1,
      orphanUploads: 2,
    });
    // Push notifications (docs/PUSH_NOTIFICATIONS.md) are purged in the same pass.
    expect(mocks.pushPurge).toHaveBeenCalledWith(now);
    // Bounce records (docs/EMAIL_BOUNCES.md): soft bounces after seven days, ended soft-bounce suppressions, daily counts after 90 days, bounce mailbox send records after 30 days.
    expect(mocks.emailSoftBounce).toHaveBeenCalledWith({ where: { occurredAt: { lt: new Date("2030-02-22T00:00:00.000Z") } } });
    expect(mocks.emailSuppression).toHaveBeenCalledWith({ where: { reason: "SOFT_BOUNCE", expiresAt: { lte: now } } });
    expect(mocks.emailDeliveryDay).toHaveBeenCalledWith({ where: { day: { lt: new Date("2029-12-01T00:00:00.000Z") } } });
    expect(mocks.emailSendRecord).toHaveBeenCalledWith({ where: { createdAt: { lt: new Date("2030-01-30T00:00:00.000Z") } } });
    expect(mocks.emailFeedbackReceipt).toHaveBeenCalledWith({ where: { receivedAt: { lt: new Date("2030-01-30T00:00:00.000Z") } } });
    // Unused uploads are swept in the same pass (hourly inside lib/uploadCleanup.ts).
    expect(mocks.sweep).toHaveBeenCalledWith(now);
    expect(mocks.orgInvite).toHaveBeenCalledWith({ where: { usedAt: null, expiresAt: { lt: now } } });
    expect(mocks.collaboratorInvite).toHaveBeenCalledWith({ where: { usedAt: null, expiresAt: { lt: now } } });
    expect(mocks.outbox).toHaveBeenNthCalledWith(1, { where: { status: OutboxStatus.SENT, sentAt: { lt: new Date("2030-01-30T00:00:00.000Z") } } });
    expect(mocks.outbox).toHaveBeenNthCalledWith(2, { where: { status: OutboxStatus.FAILED, createdAt: { lt: new Date("2030-01-30T00:00:00.000Z") } } });
    // Rotated refresh-token digests go as soon as their session is revoked or expired.
    expect(mocks.mobileRefreshTokenHistory).toHaveBeenCalledWith({ where: { OR: [
      { session: { OR: [{ revokedAt: { not: null } }, { refreshExpiresAt: { lt: now } }] } },
      { rotatedAt: { lt: new Date(now.getTime() - 60 * 24 * 60 * 60_000) } },
    ] } });
    // Webhook delivery history is kept for 30 days whatever OUTBOX_RETENTION_DAYS says; live leases are never purged.
    expect(mocks.webhookDelivery).toHaveBeenCalledWith({ where: { createdAt: { lt: new Date("2030-01-30T00:00:00.000Z") }, status: { not: "PROCESSING" } } });
    // Live wallet passes go 30 days after their event ends.
    expect(mocks.walletPass).toHaveBeenCalledWith({ where: { endsAt: { lt: new Date("2030-01-30T00:00:00.000Z") } } });
    // Follow requests nobody confirmed go once their link expires; confirmed follows are never touched.
    expect(mocks.follower).toHaveBeenCalledWith({ where: { confirmedAt: null, confirmExpiresAt: { lt: now } } });
    // Machine API idempotency keys go once they expire (24 hours after the first request).
    expect(mocks.apiIdempotencyKey).toHaveBeenCalledWith({ where: { expiresAt: { lt: now } } });
    // Daily MCP call counts are kept 90 days (docs/MCP.md).
    expect(mocks.mcpUsageDay).toHaveBeenCalledWith({ where: { day: { lt: new Date("2029-12-01T00:00:00.000Z") } } });
    // MCP OAuth (docs/MCP.md): codes a day after expiry; ended grants, and revoked ones after 30 days; unused registrations without grants or codes.
    expect(mocks.mcpOAuthCode).toHaveBeenCalledWith({ where: { expiresAt: { lt: new Date("2030-02-28T00:00:00.000Z") } } });
    expect(mocks.mcpOAuthGrant).toHaveBeenCalledWith({ where: { OR: [
      { refreshExpiresAt: { lt: now } },
      { endsAt: { lt: now } },
      { revokedAt: { lt: new Date("2030-01-30T00:00:00.000Z") } },
    ] } });
    expect(mocks.mcpOAuthClient).toHaveBeenCalledWith({ where: {
      grants: { none: {} },
      authorizationCodes: { none: {} },
      OR: [
        // Never used within three hours of registering.
        { lastUsedAt: null, createdAt: { lt: new Date("2030-02-28T21:00:00.000Z") } },
        { lastUsedAt: { lt: new Date("2029-12-01T00:00:00.000Z") } },
      ],
    } });
  });

  it("never fails the retention pass when the push clean-up fails", async () => {
    mocks.pushPurge.mockRejectedValue(new Error("database busy"));
    await expect(purgeExpiredOperationalData(new Date("2030-03-01T00:00:00.000Z"))).resolves.toMatchObject({ pushMessages: 0, ticketPushDevices: 0, stalePushDevices: 0 });
  });

  it("never fails the retention pass when the upload sweep fails", async () => {
    mocks.sweep.mockRejectedValue(new Error("storage down"));
    await expect(purgeExpiredOperationalData(new Date("2030-03-01T00:00:00.000Z"))).resolves.toMatchObject({ orphanUploads: 0 });
  });
});
