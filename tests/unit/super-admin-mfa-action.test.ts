import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSuperAdmin: vi.fn(),
  rateLimit: vi.fn(),
  attempt: vi.fn(),
  userFind: vi.fn(),
  auditCreate: vi.fn(),
  decrypt: vi.fn(),
  verify: vi.fn(),
  createProof: vi.fn(),
  cookieSet: vi.fn(),
}));

vi.mock("@/lib/permissions", () => ({ requireSuperAdmin: mocks.requireSuperAdmin }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/mfaLockout", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/mfaLockout")>()), attemptSecondFactor: mocks.attempt }));
vi.mock("@/lib/db", () => ({ prisma: {
  user: { findUnique: mocks.userFind },
  auditEvent: { create: mocks.auditCreate },
} }));
vi.mock("@/lib/mfa", () => ({
  decryptMfaSecret: mocks.decrypt,
  consumeMfaCode: mocks.verify,
}));
vi.mock("@/lib/superAdminMfa", () => ({
  createSuperAdminMfaProof: mocks.createProof,
  SUPER_ADMIN_MFA_COOKIE: "mfa-proof",
  SUPER_ADMIN_MFA_MAX_AGE_SECONDS: 600,
}));
vi.mock("next/headers", () => ({ cookies: vi.fn().mockResolvedValue({ set: mocks.cookieSet }) }));

import { verifySuperAdminMfa } from "@/app/actions/super-admin-mfa";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSuperAdmin.mockResolvedValue({ user: { id: "admin_1", email: "admin@example.test" }, authenticatedAt: 1_765_000_000_000 });
  mocks.rateLimit.mockResolvedValue(false);
  // No delay running: the real module's contract with the count left out.
  mocks.attempt.mockImplementation(async (_userId: string, _surface: string, verify: () => Promise<boolean>) => ({ status: (await verify()) ? "ok" : "invalid" }));
  mocks.userFind.mockResolvedValue({
    email: "admin@example.test",
    mfaSecretEncrypted: "encrypted",
    mfaEnabledAt: new Date(),
    sessionVersion: 4,
  });
  mocks.decrypt.mockReturnValue("SECRET");
  mocks.verify.mockReturnValue(true);
  mocks.createProof.mockReturnValue("signed-proof");
});

describe("super-admin MFA action", () => {
  it("applies the strict authentication limit before verifying a code", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(verifySuperAdminMfa({ code: "123456" })).resolves.toEqual({
      ok: false,
      error: "Too many attempts. Please try again later.",
    });
    expect(mocks.rateLimit).toHaveBeenCalledWith("auth", "admin_1");
    expect(mocks.userFind).not.toHaveBeenCalled();
  });

  it("issues no proof, and uses up no code, for a session that does not say when it signed in", async () => {
    mocks.requireSuperAdmin.mockResolvedValue({ user: { id: "admin_1", email: "admin@example.test" } });
    await expect(verifySuperAdminMfa({ code: "123456" })).resolves.toEqual({ ok: false, error: "Sign in again before accessing super admin." });
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.cookieSet).not.toHaveBeenCalled();
  });

  it("sets a short-lived HttpOnly proof only after successful TOTP verification", async () => {
    await expect(verifySuperAdminMfa({ code: "123456" })).resolves.toEqual({ ok: true });
    // Bound to the sign-in that passed the step-up, so signing out ends it.
    expect(mocks.createProof).toHaveBeenCalledExactlyOnceWith("admin_1", 4, 1_765_000_000_000);
    expect(mocks.cookieSet).toHaveBeenCalledWith("mfa-proof", "signed-proof", expect.objectContaining({
      httpOnly: true,
      sameSite: "strict",
      maxAge: 600,
      path: "/super-admin",
    }));
    expect(mocks.auditCreate).toHaveBeenCalledOnce();
    // The stored seed is opened as this account's seed, not as anyone else's.
    expect(mocks.decrypt).toHaveBeenCalledWith("encrypted", { userId: "admin_1", purpose: "seed" });
    expect(mocks.attempt).toHaveBeenCalledWith("admin_1", "super_admin_step_up", expect.any(Function));
  });

  it("issues no proof and does not look at the code while second-factor attempts are paused", async () => {
    mocks.attempt.mockResolvedValue({ status: "locked", retryAfterSeconds: 61 });
    await expect(verifySuperAdminMfa({ code: "123456" })).resolves.toEqual({
      ok: false,
      error: "Too many incorrect codes. Try again in 2 minutes.",
    });
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.cookieSet).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("counts a wrong step-up code against the account and issues no proof", async () => {
    mocks.verify.mockReturnValue(false);
    await expect(verifySuperAdminMfa({ code: "000000" })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    expect(mocks.attempt).toHaveBeenCalledOnce();
    expect(mocks.cookieSet).not.toHaveBeenCalled();
  });
});
