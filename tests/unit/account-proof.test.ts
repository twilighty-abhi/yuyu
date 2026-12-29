import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Proof of the account for takeover-grade changes (lib/accountProof.ts): an
 * authenticator code with two-step verification on, otherwise the current
 * password, and nothing more for an account that signs in with Google only.
 */

const mocks = vi.hoisted(() => ({ find: vi.fn(), compare: vi.fn(), consume: vi.fn(), recovery: vi.fn(), attempt: vi.fn(), audit: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: {
  user: { findUnique: mocks.find },
  $transaction: (run: (tx: unknown) => unknown) => run({ auditEvent: { create: mocks.audit } }),
} }));
vi.mock("bcryptjs", () => ({ default: { compare: mocks.compare } }));
vi.mock("@/lib/mfa", () => ({ consumeMfaCode: mocks.consume, consumeRecoveryCode: mocks.recovery, decryptMfaSecret: () => "seed" }));
vi.mock("@/lib/mfaLockout", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/mfaLockout")>()), attemptSecondFactor: mocks.attempt }));

import { accountProofKind, verifyAccountProof } from "@/lib/accountProof";

const passwordAccount = { email: "person@example.test", passwordHash: "hash", mfaSecretEncrypted: null };
const mfaAccount = { email: "person@example.test", passwordHash: "hash", mfaSecretEncrypted: "v2.seed" };
const googleOnly = { email: "person@example.test", passwordHash: null, mfaSecretEncrypted: null };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.attempt.mockImplementation(async (_userId: string, _surface: string, verify: () => Promise<boolean>) => ({ status: (await verify()) ? "ok" : "invalid" }));
  mocks.compare.mockResolvedValue(true);
  mocks.consume.mockResolvedValue(true);
  mocks.recovery.mockResolvedValue(false);
});

describe("accountProofKind", () => {
  it("asks for a code with MFA on, otherwise the password, otherwise nothing", () => {
    expect(accountProofKind({ mfaEnabled: true, hasPassword: true })).toBe("totp");
    expect(accountProofKind({ mfaEnabled: true, hasPassword: false })).toBe("totp");
    expect(accountProofKind({ mfaEnabled: false, hasPassword: true })).toBe("password");
    expect(accountProofKind({ mfaEnabled: false, hasPassword: false })).toBe("none");
  });
});

describe("verifyAccountProof", () => {
  it("needs the current password of a password account", async () => {
    mocks.find.mockResolvedValue(passwordAccount);
    await expect(verifyAccountProof("user_1", "change_email", {})).resolves.toEqual({ ok: false, error: "Enter your current password." });
    expect(mocks.compare).not.toHaveBeenCalled();
    mocks.compare.mockResolvedValueOnce(false);
    await expect(verifyAccountProof("user_1", "change_email", { currentPassword: "wrong" })).resolves.toEqual({ ok: false, error: "Current password is incorrect." });
    await expect(verifyAccountProof("user_1", "change_email", { currentPassword: "right" })).resolves.toEqual({ ok: true });
    expect(mocks.compare).toHaveBeenLastCalledWith("right", "hash");
    // A code is no substitute for the password of an account without MFA.
    await expect(verifyAccountProof("user_1", "change_email", { code: "123456" })).resolves.toEqual({ ok: false, error: "Enter your current password." });
  });

  it("needs a current authenticator code with MFA on, claimed once and counted against the account", async () => {
    mocks.find.mockResolvedValue(mfaAccount);
    // The password alone is not enough once two-step verification is on.
    await expect(verifyAccountProof("user_1", "change_email", { currentPassword: "right" })).resolves.toEqual({ ok: false, error: "Enter the six-digit code from your authenticator app." });
    expect(mocks.attempt).not.toHaveBeenCalled();
    await expect(verifyAccountProof("user_1", "change_email", { code: "123456" })).resolves.toEqual({ ok: true });
    expect(mocks.attempt).toHaveBeenCalledWith("user_1", "change_email", expect.any(Function));
    expect(mocks.consume).toHaveBeenCalledWith("seed", "person@example.test", "123456");
    mocks.consume.mockResolvedValue(false);
    await expect(verifyAccountProof("user_1", "change_email", { code: "000000" })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    mocks.attempt.mockResolvedValueOnce({ status: "locked", retryAfterSeconds: 120 });
    await expect(verifyAccountProof("user_1", "change_email", { code: "000000" })).resolves.toEqual({ ok: false, error: "Too many incorrect codes. Try again in 2 minutes." });
  });

  it("takes a recovery code only where the caller allows it, and audits its use", async () => {
    mocks.find.mockResolvedValue(mfaAccount);
    mocks.consume.mockResolvedValue(false);
    mocks.recovery.mockResolvedValue(true);
    await expect(verifyAccountProof("user_1", "change_email", { code: "ABCD-EF12-3456" })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    expect(mocks.recovery).not.toHaveBeenCalled();
    await expect(verifyAccountProof("user_1", "delete_account", { code: "ABCD-EF12-3456" }, { allowRecoveryCode: true })).resolves.toEqual({ ok: true });
    expect(mocks.audit).toHaveBeenCalledWith({ data: { action: "MFA_RECOVERY_CODE_USED", actorUserId: "user_1", targetType: "User", targetId: "user_1", metadata: { context: "delete_account" } } });
  });

  it("asks a Google-only account for nothing beyond the recent sign-in the caller checked", async () => {
    mocks.find.mockResolvedValue(googleOnly);
    await expect(verifyAccountProof("user_1", "enable_mfa", {})).resolves.toEqual({ ok: true });
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.attempt).not.toHaveBeenCalled();
  });
});
