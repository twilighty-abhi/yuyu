import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextAuthConfig } from "next-auth";
import type { CredentialsConfig } from "next-auth/providers/credentials";

const mocks = vi.hoisted(() => ({ config: null as unknown, find: vi.fn(), accountFind: vi.fn(), compare: vi.fn(), limit: vi.fn(), registrationEnabled: vi.fn(), consume: vi.fn(), recovery: vi.fn(), attempt: vi.fn() }));
vi.mock("next-auth", () => ({
  default: (factory: unknown) => { mocks.config = factory; return {}; },
  CredentialsSignin: class extends Error {},
}));
vi.mock("next-auth/providers/credentials", () => ({ default: (options: unknown) => options }));
vi.mock("@/lib/authAdapter", () => ({ authAdapter: {} }));
vi.mock("@/lib/db", () => ({ prisma: { user: { findUnique: mocks.find }, account: { findUnique: mocks.accountFind }, auditEvent: { create: vi.fn() }, $transaction: (run: (tx: unknown) => unknown) => run({ auditEvent: { create: vi.fn() } }) } }));
vi.mock("bcryptjs", () => ({ default: { compare: mocks.compare } }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.limit }));
vi.mock("@/lib/mfa", () => ({ consumeMfaCode: mocks.consume, consumeRecoveryCode: mocks.recovery, decryptMfaSecret: () => "synthetic-seed" }));
vi.mock("@/lib/mfaLockout", () => ({ attemptSecondFactor: mocks.attempt }));
vi.mock("@/lib/instanceSettings", () => ({ getGoogleSsoSettings: async () => null, isNewUserRegistrationEnabled: mocks.registrationEnabled }));
import "@/lib/auth";
let config: NextAuthConfig;
beforeEach(async () => {
  vi.clearAllMocks();
  config = await (mocks.config as () => Promise<NextAuthConfig>)();
  mocks.limit.mockResolvedValue(false);
  mocks.compare.mockResolvedValue(true);
  mocks.find.mockResolvedValue({ id: "user_1", email: "person@example.test", emailVerified: new Date(), passwordHash: "hash", sessionVersion: 2 });
  mocks.accountFind.mockResolvedValue(null);
  mocks.registrationEnabled.mockResolvedValue(true);
});
const jwt = (args: unknown) => config.callbacks!.jwt!(args as Parameters<NonNullable<NonNullable<NextAuthConfig["callbacks"]>["jwt"]>>[0]);
const authorize = (raw: Record<string, string>) => {
  const provider = config.providers[0] as CredentialsConfig;
  return provider.authorize(raw, new Request("https://example.test/api/auth/callback/credentials"));
};
describe("authentication boundary", () => {
  it("limits the normalized account before reading or hashing", async () => {
    mocks.limit.mockResolvedValue(true);
    expect(await authorize({ email: " PERSON@example.test ", password: "password" })).toBeNull();
    expect(mocks.limit).toHaveBeenCalledWith("auth", "person@example.test");
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.compare).not.toHaveBeenCalled();
  });
  it("performs dummy password work for missing identities", async () => {
    mocks.find.mockResolvedValue(null);
    expect(await authorize({ email: "person@example.test", password: "password" })).toBeNull();
    expect(mocks.compare).toHaveBeenCalledOnce();
  });
  it("rejects oversized credentials before expensive work", async () => {
    expect(await authorize({ email: "person@example.test", password: "a".repeat(129) })).toBeNull();
    expect(mocks.find).not.toHaveBeenCalled();
  });
  it("binds successful password proof to its session version", async () => {
    expect(await authorize({ email: "person@example.test", password: "password" })).toMatchObject({ id: "user_1", sessionVersion: 2 });
  });
  it("counts second-factor attempts per account only after a correct password", async () => {
    mocks.find.mockResolvedValue({ id: "user_1", email: "person@example.test", emailVerified: new Date(), passwordHash: "hash", sessionVersion: 2, mfaSecretEncrypted: "encrypted" });
    mocks.attempt.mockImplementation(async (_userId: string, _surface: string, verify: () => Promise<boolean>) => ({ status: (await verify()) ? "ok" : "invalid" }));
    mocks.consume.mockResolvedValue(false);
    mocks.recovery.mockResolvedValue(false);
    expect(await authorize({ email: "person@example.test", password: "password", totp: "000000" })).toBeNull();
    expect(mocks.attempt).toHaveBeenCalledWith("user_1", "sign_in", expect.any(Function));

    mocks.attempt.mockClear();
    mocks.compare.mockResolvedValue(false);
    expect(await authorize({ email: "person@example.test", password: "wrong", totp: "000000" })).toBeNull();
    expect(mocks.attempt).not.toHaveBeenCalled();
  });
  it("reports paused second-factor attempts with their own code and does not look at the code", async () => {
    mocks.find.mockResolvedValue({ id: "user_1", email: "person@example.test", emailVerified: new Date(), passwordHash: "hash", sessionVersion: 2, mfaSecretEncrypted: "encrypted" });
    mocks.attempt.mockResolvedValue({ status: "locked", retryAfterSeconds: 60 });
    await expect(authorize({ email: "person@example.test", password: "password", totp: "123456" })).rejects.toMatchObject({ code: "mfa_locked" });
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.recovery).not.toHaveBeenCalled();
  });
  it("rejects a login racing credential revocation", async () => {
    expect(await jwt({ token: {}, user: { id: "user_1", sessionVersion: 1 } })).toBeNull();
  });
  it.each([{}, { sessionVersion: 1 }, { sessionVersion: 2, sessionRevoked: true }])("clears stale sessions %j", async (token) => {
    expect(await jwt({ token: { sub: "user_1", ...token } })).toBeNull();
  });
  it("does not let session updates renew authentication freshness", async () => {
    const token = { sub: "user_1", sessionVersion: 2, authenticatedAt: 123 };
    expect(await jwt({ token, trigger: "update", session: { authenticatedAt: Date.now(), sessionVersion: 99 } })).toEqual(token);
  });
  it("clears deleted users", async () => {
    mocks.find.mockResolvedValue(null);
    expect(await jwt({ token: { sub: "user_1", sessionVersion: 2 } })).toBeNull();
  });
  it("rejects linking Google to an unverified pre-registered password", async () => {
    mocks.find.mockResolvedValue({ passwordHash: "attacker-hash", emailVerified: null });
    const callback = config.callbacks!.signIn!;
    expect(await callback({ user: { email: "person@example.test" }, account: { provider: "google" }, profile: { email_verified: true } } as Parameters<typeof callback>[0])).toBe(false);
  });

  it("creates an account for a verified new Google identity when registration is enabled", async () => {
    mocks.find.mockResolvedValue(null);
    const callback = config.callbacks!.signIn!;
    await expect(callback({
      user: { email: "new-person@example.test" },
      account: { provider: "google", providerAccountId: "google-user" },
      profile: { email_verified: true },
    } as Parameters<typeof callback>[0])).resolves.toBe(true);
  });

  it("does not send a new Google identity to signup when account creation is disabled", async () => {
    mocks.find.mockResolvedValue(null);
    mocks.registrationEnabled.mockResolvedValue(false);
    const callback = config.callbacks!.signIn!;
    await expect(callback({
      user: { email: "new-person@example.test" },
      account: { provider: "google", providerAccountId: "google-user" },
      profile: { email_verified: true },
    } as Parameters<typeof callback>[0])).resolves.toBe("/login?error=account_creation_disabled");
  });
});
