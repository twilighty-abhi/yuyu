import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSuperAdminMfa: vi.fn(),
  rateLimit: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  deliver: vi.fn(),
  tokenDelete: vi.fn(),
  outboxUpdate: vi.fn(),
}));

vi.mock("@/lib/permissions", () => ({ requireSuperAdminMfa: mocks.requireSuperAdminMfa }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/db", () => ({ prisma: {
  verificationToken: { deleteMany: mocks.tokenDelete },
} }));
vi.mock("@/lib/outbox", () => ({ requeueFailedOutboxMessages: mocks.outboxUpdate }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/outboxWorker", () => ({ drainOutbox: mocks.deliver }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));

import {
  deliverInstanceOutbox,
  purgeExpiredVerificationTokens,
  recordBackupRestoreVerification,
  retryFailedOutboxMessages,
} from "@/app/actions/instance";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSuperAdminMfa.mockResolvedValue({ user: { id: "admin_1" } });
  mocks.rateLimit.mockResolvedValue(false);
  mocks.deliver.mockResolvedValue({ sent: 2, failed: 1 });
  mocks.tokenDelete.mockResolvedValue({ count: 4 });
  mocks.outboxUpdate.mockResolvedValue(3);
  mocks.audit.mockResolvedValue({});
});

describe("super-admin maintenance actions", () => {
  // The requeued rows' state (due now in UTC, fresh retry budget, cleared
  // lock, broadcast failed counts reversed) is checked against PostgreSQL in
  // tests/integration/broadcast-delivery-counts.db.test.ts.
  it("requeues failed email from the last 7 days and audits the count", async () => {
    await expect(retryFailedOutboxMessages()).resolves.toEqual({ ok: true, data: { retried: 3 } });
    // Only failures from the last 7 days are resent.
    const cutoff = (mocks.outboxUpdate.mock.calls[0]![0] as Date).getTime();
    expect(Date.now() - cutoff).toBeGreaterThanOrEqual(7 * 24 * 60 * 60_000 - 1_000);
    expect(Date.now() - cutoff).toBeLessThan(7 * 24 * 60 * 60_000 + 60_000);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "FAILED_OUTBOX_MESSAGES_REQUEUED", actorUserId: "admin_1", metadata: { retried: 3 } }));
  });

  it("delivers at the configured rate within a short budget, audits counts, and refreshes the super-admin pages", async () => {
    await expect(deliverInstanceOutbox()).resolves.toEqual({ ok: true, data: { sent: 2, failed: 1 } });
    expect(mocks.deliver).toHaveBeenCalledWith({ budgetMs: 20_000 });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "INSTANCE_OUTBOX_DELIVERED", metadata: { sent: 2, failed: 1 } }));
    expect(mocks.revalidate).toHaveBeenCalledWith("/super-admin", "layout");
  });

  it("purges only expired verification tokens", async () => {
    await expect(purgeExpiredVerificationTokens()).resolves.toEqual({ ok: true, data: { deleted: 4 } });
    const where = mocks.tokenDelete.mock.calls[0]![0].where;
    expect(where.expires.lt).toBeInstanceOf(Date);
  });

  it("records a restore drill as an audit event only", async () => {
    await expect(recordBackupRestoreVerification()).resolves.toEqual({ ok: true });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "BACKUP_RESTORE_VERIFIED", actorUserId: "admin_1" }));
    expect(mocks.outboxUpdate).not.toHaveBeenCalled();
  });

  it("turns database failures into UI-safe errors without leaking detail or revalidating", async () => {
    mocks.deliver.mockRejectedValue(new Error("connect ECONNREFUSED postgres://user:secret@db"));
    mocks.outboxUpdate.mockRejectedValue(new Error("db down"));
    mocks.tokenDelete.mockRejectedValue(new Error("db down"));
    mocks.audit.mockRejectedValue(new Error("db down"));

    for (const action of [deliverInstanceOutbox, retryFailedOutboxMessages, purgeExpiredVerificationTokens, recordBackupRestoreVerification]) {
      const result = await action();
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/secret|ECONNREFUSED|db down/);
    }
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it("lets the MFA step-up redirect propagate instead of reporting it as a failure", async () => {
    const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/super-admin-mfa;307;" });
    mocks.requireSuperAdminMfa.mockRejectedValue(redirect);
    await expect(retryFailedOutboxMessages()).rejects.toBe(redirect);
    expect(mocks.outboxUpdate).not.toHaveBeenCalled();
  });

  it("rate limits every control before mutating", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    for (const action of [deliverInstanceOutbox, retryFailedOutboxMessages, purgeExpiredVerificationTokens, recordBackupRestoreVerification]) {
      await expect(action()).resolves.toEqual({ ok: false, error: "Too many requests. Try again shortly." });
    }
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.outboxUpdate).not.toHaveBeenCalled();
    expect(mocks.tokenDelete).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
