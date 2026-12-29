import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  $transaction: vi.fn(),
}));
const rateLimitMock = vi.hoisted(() => vi.fn());
const mailboxLimitMock = vi.hoisted(() => vi.fn());
const recordMailboxMock = vi.hoisted(() => vi.fn());
const enqueueResetMock = vi.hoisted(() => vi.fn());
const bcryptMock = vi.hoisted(() => ({ hash: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: rateLimitMock, isMailboxEmailRateLimited: mailboxLimitMock, recordMailboxEmail: recordMailboxMock }));
vi.mock("@/lib/outbox", () => ({ enqueuePasswordReset: enqueueResetMock }));
vi.mock("bcryptjs", () => ({ default: bcryptMock }));

import { confirmPasswordReset, requestPasswordReset } from "@/app/actions/password-reset";

const tx = {
  $queryRaw: vi.fn(),
  verificationToken: {
    deleteMany: vi.fn(),
    create: vi.fn(),
    count: vi.fn(),
  },
  user: { update: vi.fn() },
  session: { deleteMany: vi.fn() },
  mobileSession: { updateMany: vi.fn() },
  pushSubscription: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  personalCalendarFeed: { findUnique: vi.fn(), deleteMany: vi.fn() },
  mcpOAuthGrant: { updateMany: vi.fn(async () => ({ count: 0 })) },
  mcpOAuthAuthorizationCode: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  auditEvent: { create: vi.fn() },
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_BASE_URL = "http://localhost:3000";
  rateLimitMock.mockResolvedValue(false);
  mailboxLimitMock.mockResolvedValue(false);
  tx.verificationToken.count.mockResolvedValue(0);
  prismaMock.user.findUnique.mockResolvedValue({ id: "user_1", passwordHash: "hash" });
  prismaMock.$transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<void>) => callback(tx));
  tx.user.update.mockResolvedValue({ id: "user_1" });
  tx.verificationToken.deleteMany.mockResolvedValue({ count: 0 });
  tx.verificationToken.create.mockResolvedValue({});
  enqueueResetMock.mockResolvedValue(undefined);
  bcryptMock.hash.mockResolvedValue("new-password-hash");
});

describe("confirmPasswordReset", () => {
  it("atomically consumes the exact unexpired token before changing credentials", async () => {
    tx.verificationToken.deleteMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(confirmPasswordReset({
      email: "person@example.com",
      token: "a".repeat(64),
      password: "new-password",
    })).resolves.toEqual({ ok: true, data: { reset: true } });

    expect(tx.user.update).toHaveBeenCalledWith({
      where: { email: "person@example.com" },
      data: { passwordHash: "new-password-hash", emailVerified: expect.any(Date), sessionVersion: { increment: 1 } },
      select: { id: true },
    });
    // The second-factor count (lib/mfaLockout.ts) is left as it was: a mailbox is not a second factor.
    expect(JSON.stringify(tx.user.update.mock.calls)).not.toMatch(/mfaFailedAttempts|mfaLastFailedAt/);
    // Every open reset link for the address goes with the one that was used.
    expect(tx.verificationToken.deleteMany).toHaveBeenCalledWith({ where: { identifier: "reset:person@example.com" } });
  });

  it("does not update a user when the token was already consumed", async () => {
    tx.verificationToken.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(confirmPasswordReset({
      email: "person@example.com",
      token: "a".repeat(64),
      password: "new-password",
    })).resolves.toEqual({ ok: false, error: "Invalid or expired reset link." });
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it("limits confirmation per client address and link, never per email address", async () => {
    const token = "a".repeat(64);
    await confirmPasswordReset({ email: "person@example.com", token, password: "new-password" });
    expect(rateLimitMock).toHaveBeenCalledTimes(1);
    expect(rateLimitMock).toHaveBeenCalledWith("auth", token);

    rateLimitMock.mockResolvedValue(true);
    await expect(confirmPasswordReset({ email: "person@example.com", token, password: "new-password" }))
      .resolves.toEqual({ ok: false, error: "Invalid or expired reset link." });
    expect(bcryptMock.hash).toHaveBeenCalledTimes(1);
  });
});

describe("requestPasswordReset", () => {
  it("limits requests per mailbox, however the address is tagged", async () => {
    await requestPasswordReset({ email: "Person+reset@Example.com" });
    expect(mailboxLimitMock).toHaveBeenCalledWith("passwordReset", "person@example.com");
  });

  it("never removes a live link, and sends nothing new while three are live", async () => {
    await requestPasswordReset({ email: "person@example.com" });
    // Only expired links are cleared.
    expect(tx.verificationToken.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { identifier: "reset:person@example.com", expires: { lte: expect.any(Date) } } });
    expect(recordMailboxMock).toHaveBeenCalledExactlyOnceWith("passwordReset", "person@example.com");

    vi.clearAllMocks();
    tx.verificationToken.count.mockResolvedValue(3);
    await expect(requestPasswordReset({ email: "person@example.com" })).resolves.toEqual({ ok: true, data: { sent: true } });
    expect(tx.verificationToken.create).not.toHaveBeenCalled();
    expect(enqueueResetMock).not.toHaveBeenCalled();
    // Nothing sent, so the mailbox's budget is untouched.
    expect(recordMailboxMock).not.toHaveBeenCalled();
  });

  it("counts the mailbox only when a link is sent, with the same answer when over the limit or unknown", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    await expect(requestPasswordReset({ email: "nobody@example.com" })).resolves.toEqual({ ok: true, data: { sent: true } });
    expect(recordMailboxMock).not.toHaveBeenCalled();
    mailboxLimitMock.mockResolvedValue(true);
    prismaMock.user.findUnique.mockClear();
    await expect(requestPasswordReset({ email: "person@example.com" })).resolves.toEqual({ ok: true, data: { sent: true } });
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
  });

  it("atomically queues a reset link with its one-time token", async () => {
    await expect(requestPasswordReset({ email: "person@example.com" })).resolves.toEqual({
      ok: true,
      data: { sent: true },
    });

    expect(tx.verificationToken.create).toHaveBeenCalledTimes(1);
    expect(enqueueResetMock).toHaveBeenCalledWith(tx, {
      to: "person@example.com",
      resetUrl: expect.stringMatching(/^http:\/\/localhost:3000\/reset-password\?token=[a-f0-9]{64}&email=person%40example\.com$/),
      expiresAt: expect.any(String),
    });
    expect(enqueueResetMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      tx.verificationToken.create.mock.invocationCallOrder[0],
    );
  });
});
