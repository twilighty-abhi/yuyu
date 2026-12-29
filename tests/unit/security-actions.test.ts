import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(), recent: vi.fn(), createEnrollment: vi.fn(), decrypt: vi.fn(), encrypt: vi.fn(), generateCodes: vi.fn(), hashCode: vi.fn(), verify: vi.fn(),
  rateLimit: vi.fn(), attempt: vi.fn(), consume: vi.fn(), proof: vi.fn(),
  pending: vi.fn(), userFind: vi.fn(), userUpdate: vi.fn(), sessionDelete: vi.fn(), tokenDelete: vi.fn(), tokenCreate: vi.fn(), auditCreate: vi.fn(), transaction: vi.fn(), mobileRevoke: vi.fn(),
  feedFind: vi.fn(), feedDelete: vi.fn(), mcpGrantRevoke: vi.fn(async () => ({ count: 0 })), mcpCodeDelete: vi.fn(async () => ({ count: 0 })),
}));

vi.mock("@/lib/permissions", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: mocks.recent }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/accountProof", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/accountProof")>()), verifyAccountProof: mocks.proof }));
vi.mock("@/lib/mfaLockout", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/mfaLockout")>()), attemptSecondFactor: mocks.attempt }));
vi.mock("@/lib/mfa", () => ({
  createMfaEnrollment: mocks.createEnrollment, decryptMfaSecret: mocks.decrypt, encryptMfaSecret: mocks.encrypt,
  generateRecoveryCodes: mocks.generateCodes, hashRecoveryCode: mocks.hashCode, verifyMfaCode: mocks.verify, consumeMfaCode: mocks.consume,
  recoveryCodeHashCandidates: (userId: string, code: string) => [`hash:${userId}:${code}`, `legacy:${code}`],
}));

const tx = {
  $queryRaw: vi.fn(),
  user: { update: mocks.userUpdate, updateMany: mocks.userUpdate }, session: { deleteMany: mocks.sessionDelete }, mobileSession: { updateMany: mocks.mobileRevoke }, pushSubscription: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  personalCalendarFeed: { findUnique: mocks.feedFind, deleteMany: mocks.feedDelete },
  mcpOAuthGrant: { updateMany: mocks.mcpGrantRevoke },
  mcpOAuthAuthorizationCode: { deleteMany: mocks.mcpCodeDelete },
  verificationToken: { deleteMany: mocks.tokenDelete, create: mocks.tokenCreate }, auditEvent: { create: mocks.auditCreate },
};
vi.mock("@/lib/db", () => ({ prisma: {
  verificationToken: { findFirst: mocks.pending }, user: { findUnique: mocks.userFind },
  $transaction: mocks.transaction,
} }));

import { beginMfaEnrollment, confirmMfaEnrollment, disableMfa, regenerateRecoveryCodes, revokeAllSessions } from "@/app/actions/security";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAuth.mockResolvedValue({ user: { id: "user_1", email: "person@example.com" } });
  mocks.recent.mockResolvedValue(true);
  mocks.rateLimit.mockResolvedValue(false);
  // No delay running: the real module's contract with the count left out.
  mocks.attempt.mockImplementation(async (_userId: string, _surface: string, verify: () => Promise<boolean>) => ({ status: (await verify()) ? "ok" : "invalid" }));
  mocks.createEnrollment.mockReturnValue({ secret: "SECRET", uri: "otpauth://test" });
  mocks.encrypt.mockReturnValue("encrypted");
  mocks.decrypt.mockReturnValue(JSON.stringify({ secret: "SECRET", sessionVersion: 0 }));
  mocks.verify.mockReturnValue(true);
  // consumeMfaCode follows verify unless a test says otherwise.
  mocks.consume.mockImplementation(async (...args: unknown[]) => mocks.verify(...args));
  mocks.proof.mockResolvedValue({ ok: true });
  mocks.generateCodes.mockReturnValue(["ABCD-EF12-3456"]);
  mocks.hashCode.mockImplementation((userId: string, value: string) => `hash:${userId}:${value}`);
  mocks.pending.mockResolvedValue({ token: "pending" });
  mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", recoveryCodeHashes: [] });
  mocks.userUpdate.mockResolvedValue({ count: 1 });
  mocks.tokenDelete.mockResolvedValue({ count: 1 });
  mocks.transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
});

describe("account security actions", () => {
  it("creates and confirms an MFA enrollment", async () => {
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: null, sessionVersion: 0 });
    await expect(beginMfaEnrollment()).resolves.toEqual({ ok: true, data: { secret: "SECRET", uri: "otpauth://test" } });
    await expect(confirmMfaEnrollment({ code: "123456" })).resolves.toEqual({ ok: true, data: { recoveryCodes: ["ABCD-EF12-3456"] } });
    expect(mocks.userUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ mfaEnabledAt: expect.any(Date), sessionVersion: { increment: 1 } }) }));
    expect(mocks.auditCreate).toHaveBeenCalled();
    // The pending setup and the stored seed are bound to this account under different purposes,
    // and each recovery-code hash to this account.
    expect(mocks.encrypt.mock.calls.map(([, binding]) => binding)).toEqual([{ userId: "user_1", purpose: "enrolment" }, { userId: "user_1", purpose: "seed" }]);
    expect(mocks.decrypt).toHaveBeenCalledWith("pending", { userId: "user_1", purpose: "enrolment" });
    expect(mocks.userUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ recoveryCodeHashes: ["hash:user_1:ABCD-EF12-3456"] }) }));
  });

  it("asks for the current password before setup starts, and starts nothing when it is wrong", async () => {
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: null, sessionVersion: 0 });
    await expect(beginMfaEnrollment({ currentPassword: "correct horse" })).resolves.toMatchObject({ ok: true });
    expect(mocks.proof).toHaveBeenCalledWith("user_1", "enable_mfa", { currentPassword: "correct horse" });
    mocks.tokenCreate.mockClear();
    mocks.proof.mockResolvedValue({ ok: false, error: "Current password is incorrect." });
    await expect(beginMfaEnrollment({ currentPassword: "wrong" })).resolves.toEqual({ ok: false, error: "Current password is incorrect." });
    expect(mocks.tokenCreate).not.toHaveBeenCalled();
    expect(mocks.createEnrollment).toHaveBeenCalledTimes(1);
    // Unknown fields are refused.
    expect((await beginMfaEnrollment({ currentPassword: "x", userId: "user_2" })).ok).toBe(false);
  });

  it("claims the enrolment code like any authenticator code, so it can't be used again", async () => {
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: null, sessionVersion: 0 });
    // A code that is valid but already claimed (for example used a moment ago) is refused.
    mocks.consume.mockResolvedValue(false);
    await expect(confirmMfaEnrollment({ code: "123456" })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    expect(mocks.consume).toHaveBeenCalledWith("SECRET", "person@example.com", "123456");
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("disables MFA with a recovery code stored in the current or the legacy form", async () => {
    mocks.verify.mockReturnValue(false);
    for (const stored of ["hash:user_1:ABCD-EF12-3456", "legacy:ABCD-EF12-3456"]) {
      mocks.userUpdate.mockClear();
      mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", recoveryCodeHashes: [stored], sessionVersion: 1 });
      await expect(disableMfa({ code: "ABCD-EF12-3456" })).resolves.toEqual({ ok: true });
      expect(mocks.decrypt).toHaveBeenLastCalledWith("encrypted", { userId: "user_1", purpose: "seed" });
      expect(mocks.userUpdate).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ recoveryCodeHashes: { hasSome: ["hash:user_1:ABCD-EF12-3456", "legacy:ABCD-EF12-3456"] } }),
      }));
    }
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", recoveryCodeHashes: ["hash:user_2:ABCD-EF12-3456"], sessionVersion: 1 });
    await expect(disableMfa({ code: "ABCD-EF12-3456" })).resolves.toEqual({ ok: false, error: "Invalid authenticator or recovery code." });
  });

  it("rejects an invalid setup code", async () => {
    mocks.verify.mockReturnValue(false);
    await expect(confirmMfaEnrollment({ code: "000000" })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
  });

  it("rate limits MFA verification before reading pending secrets", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(confirmMfaEnrollment({ code: "123456" })).resolves.toEqual({ ok: false, error: "Too many attempts. Please try again later." });
    expect(mocks.pending).not.toHaveBeenCalled();
  });

  it("disables MFA and revokes every session atomically", async () => {
    await expect(disableMfa({ code: "123456" })).resolves.toEqual({ ok: true });
    await expect(revokeAllSessions()).resolves.toEqual({ ok: true });
    expect(mocks.sessionDelete).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(mocks.mobileRevoke).toHaveBeenCalledWith({ where: { userId: "user_1", revokedAt: null }, data: { revokedAt: expect.any(Date) } });
    expect(mocks.feedFind).toHaveBeenCalledWith({ where: { userId: "user_1" }, select: { id: true } });
    // Connected AI assistants stop too (docs/MCP.md).
    expect(mocks.mcpGrantRevoke).toHaveBeenCalledWith({ where: { userId: "user_1", revokedAt: null }, data: { revokedAt: expect.any(Date), revokedReason: "signout" } });
    expect(mocks.mcpCodeDelete).toHaveBeenCalledWith({ where: { userId: "user_1", usedAt: null } });
    expect(mocks.attempt).toHaveBeenCalledWith("user_1", "disable_mfa", expect.any(Function));
  });

  it("does not look at the code or disable MFA while second-factor attempts are paused", async () => {
    mocks.attempt.mockResolvedValue({ status: "locked", retryAfterSeconds: 240 });
    await expect(disableMfa({ code: "123456" })).resolves.toEqual({ ok: false, error: "Too many incorrect codes. Try again in 4 minutes." });
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("counts a wrong disable code against the account", async () => {
    mocks.verify.mockReturnValue(false);
    await expect(disableMfa({ code: "000000" })).resolves.toEqual({ ok: false, error: "Invalid authenticator or recovery code." });
    expect(mocks.attempt).toHaveBeenCalledOnce();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });
});

it("cannot replace an existing authenticator through enrollment", async () => {
  expect((await beginMfaEnrollment()).ok).toBe(false);
  expect(mocks.tokenCreate).not.toHaveBeenCalled();
});
it("requires fresh authentication when confirming enrollment", async () => {
  mocks.recent.mockResolvedValue(false);
  expect((await confirmMfaEnrollment({ code: "123456" })).ok).toBe(false);
  expect(mocks.pending).not.toHaveBeenCalled();
});
it("does not enable MFA from an already consumed enrollment", async () => {
  mocks.tokenDelete.mockResolvedValue({ count: 0 });
  expect((await confirmMfaEnrollment({ code: "123456" })).ok).toBe(false);
  expect(mocks.userUpdate).not.toHaveBeenCalled();
});
it("does not return recovery codes when the account changed during setup", async () => {
  mocks.userUpdate.mockResolvedValue({ count: 0 });
  expect((await confirmMfaEnrollment({ code: "123456" })).ok).toBe(false);
  expect(mocks.auditCreate).not.toHaveBeenCalled();
});

describe("recovery codes", () => {
  it("replaces the codes after a recent sign-in and a current authenticator code, and audits without them", async () => {
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", sessionVersion: 3 });
    await expect(regenerateRecoveryCodes({ code: " 123456 " })).resolves.toEqual({ ok: true, data: { recoveryCodes: ["ABCD-EF12-3456"] } });
    expect(mocks.verify).toHaveBeenCalledWith(expect.anything(), "person@example.com", "123456");
    // Conditional on the same authenticator and session version; sessions are not revoked.
    expect(mocks.userUpdate).toHaveBeenCalledWith({
      where: { id: "user_1", mfaSecretEncrypted: "encrypted", sessionVersion: 3 },
      data: { recoveryCodeHashes: ["hash:user_1:ABCD-EF12-3456"] },
    });
    expect(mocks.mobileRevoke).not.toHaveBeenCalled();
    expect(mocks.auditCreate).toHaveBeenCalledExactlyOnceWith({ data: { action: "MFA_RECOVERY_CODES_REGENERATED", actorUserId: "user_1", targetType: "User", targetId: "user_1" } });
    expect(JSON.stringify(mocks.auditCreate.mock.calls)).not.toContain("ABCD");
  });

  it("counts the code with the account's other second-factor attempts and gives out nothing while they are paused", async () => {
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", sessionVersion: 3 });
    mocks.attempt.mockResolvedValue({ status: "locked", retryAfterSeconds: 120 });
    await expect(regenerateRecoveryCodes({ code: "123456" })).resolves.toEqual({ ok: false, error: "Too many incorrect codes. Try again in 2 minutes." });
    expect(mocks.attempt).toHaveBeenCalledWith("user_1", "regenerate_recovery_codes", expect.any(Function));
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("requires a recent sign-in before reading the account", async () => {
    mocks.recent.mockResolvedValue(false);
    await expect(regenerateRecoveryCodes({ code: "123456" })).resolves.toEqual({ ok: false, error: "Sign in again before replacing recovery codes." });
    expect(mocks.userFind).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("is rate limited like the other second-factor actions", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(regenerateRecoveryCodes({ code: "123456" })).resolves.toEqual({ ok: false, error: "Too many attempts. Please try again later." });
    expect(mocks.rateLimit).toHaveBeenCalledWith("auth", "user_1");
    expect(mocks.userFind).not.toHaveBeenCalled();
  });

  it("does not accept a recovery code as proof", async () => {
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", sessionVersion: 3 });
    await expect(regenerateRecoveryCodes({ code: "ABCD-EF12-3456" })).resolves.toEqual({ ok: false, error: "Enter the six-digit code from your authenticator app." });
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("keeps the old codes after a wrong authenticator code, without MFA, or when the account changed", async () => {
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", sessionVersion: 3 });
    mocks.verify.mockReturnValue(false);
    await expect(regenerateRecoveryCodes({ code: "000000" })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    expect(mocks.userUpdate).not.toHaveBeenCalled();

    mocks.verify.mockReturnValue(true);
  // consumeMfaCode follows verify unless a test says otherwise.
  mocks.consume.mockImplementation(async (...args: unknown[]) => mocks.verify(...args));
  mocks.proof.mockResolvedValue({ ok: true });
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: null, sessionVersion: 3 });
    await expect(regenerateRecoveryCodes({ code: "123456" })).resolves.toEqual({ ok: false, error: "MFA is not enabled." });

    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", sessionVersion: 3 });
    mocks.userUpdate.mockResolvedValue({ count: 0 });
    await expect(regenerateRecoveryCodes({ code: "123456" })).resolves.toEqual({ ok: false, error: "Account security changed. Sign in again and retry." });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("audits a recovery code used to disable MFA, and none when an authenticator code was used", async () => {
    mocks.userFind.mockResolvedValue({ mfaSecretEncrypted: "encrypted", recoveryCodeHashes: ["hash:user_1:ABCD-EF12-3456"], sessionVersion: 3 });
    mocks.verify.mockReturnValue(false);
    await expect(disableMfa({ code: "ABCD-EF12-3456" })).resolves.toEqual({ ok: true });
    expect(mocks.auditCreate.mock.calls.map(([call]) => call.data)).toEqual([
      { action: "MFA_RECOVERY_CODE_USED", actorUserId: "user_1", targetType: "User", targetId: "user_1", metadata: { context: "disable_mfa" } },
      { action: "MFA_DISABLED", actorUserId: "user_1", targetType: "User", targetId: "user_1" },
    ]);

    mocks.auditCreate.mockClear();
    mocks.verify.mockReturnValue(true);
  // consumeMfaCode follows verify unless a test says otherwise.
  mocks.consume.mockImplementation(async (...args: unknown[]) => mocks.verify(...args));
  mocks.proof.mockResolvedValue({ ok: true });
    await expect(disableMfa({ code: "123456" })).resolves.toEqual({ ok: true });
    expect(mocks.auditCreate.mock.calls.map(([call]) => call.data.action)).toEqual(["MFA_DISABLED"]);
  });
});
