import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextAuthConfig } from "next-auth";
import type { CredentialsConfig } from "next-auth/providers/credentials";

const mocks = vi.hoisted(() => ({ config: null as unknown, find: vi.fn(), accountFind: vi.fn(), compare: vi.fn(), limit: vi.fn(), registrationEnabled: vi.fn(), consume: vi.fn(), recovery: vi.fn() }));
vi.mock("next-auth", () => ({
  default: (factory: unknown) => { mocks.config = factory; return {}; },
  CredentialsSignin: class extends Error {},
}));
vi.mock("next-auth/providers/credentials", () => ({ default: (options: unknown) => options }));
vi.mock("@/lib/authAdapter", () => ({ authAdapter: {} }));
const auditCreate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { user: { findUnique: mocks.find }, account: { findUnique: mocks.accountFind }, auditEvent: { create: auditCreate } } }));
vi.mock("bcryptjs", () => ({ default: { compare: mocks.compare } }));
vi.mock("@/lib/actionRateLimit", () => ({ checkSignInRateLimit: mocks.limit }));
vi.mock("@/lib/mfa", () => ({ consumeMfaCode: mocks.consume, consumeRecoveryCode: mocks.recovery, decryptMfaSecret: () => "synthetic-seed" }));
vi.mock("@/lib/instanceSettings", () => ({ getGoogleSsoSettings: async () => null, isNewUserRegistrationEnabled: mocks.registrationEnabled }));
import "@/lib/auth";
let config: NextAuthConfig;
beforeEach(async () => {
  vi.clearAllMocks();
  config = await (mocks.config as () => Promise<NextAuthConfig>)();
  mocks.limit.mockResolvedValue({ limited: false, accountLimitTripped: false });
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
    mocks.limit.mockResolvedValue({ limited: true, accountLimitTripped: false });
    // The sign-in screen gets its own code, so it can say "wait" instead of "wrong password".
    await expect(authorize({ email: " PERSON@example.test ", password: "password" })).rejects.toMatchObject({ code: "rate_limited" });
    expect(mocks.limit).toHaveBeenCalledWith("person@example.test");
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });
  it("audits the moment an account-wide sign-in limit is reached, without the email", async () => {
    mocks.limit.mockResolvedValue({ limited: true, accountLimitTripped: true });
    await expect(authorize({ email: "person@example.test", password: "password" })).rejects.toMatchObject({ code: "rate_limited" });
    expect(auditCreate).toHaveBeenCalledExactlyOnceWith({ data: { action: "SIGN_IN_ACCOUNT_LIMIT_REACHED", targetType: "User", targetId: "user_1" } });
    expect(mocks.compare).not.toHaveBeenCalled();
  });
  it("writes no audit row when the limited address has no account, and survives an audit failure", async () => {
    mocks.limit.mockResolvedValue({ limited: true, accountLimitTripped: true });
    mocks.find.mockResolvedValue(null);
    await expect(authorize({ email: "nobody@example.test", password: "password" })).rejects.toMatchObject({ code: "rate_limited" });
    expect(auditCreate).not.toHaveBeenCalled();

    mocks.find.mockResolvedValue({ id: "user_1" });
    auditCreate.mockRejectedValueOnce(new Error("database unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(authorize({ email: "person@example.test", password: "password" })).rejects.toMatchObject({ code: "rate_limited" });
    expect(warn).toHaveBeenCalledWith("[auth] Could not record the account sign-in limit event");
    warn.mockRestore();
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

  it("refuses a first Google link to a password account unless Google is authoritative for the address", async () => {
    const callback = config.callbacks!.signIn!;
    const attempt = (email: string, profile: Record<string, unknown>) => callback({
      user: { email }, account: { provider: "google", providerAccountId: "google-user" }, profile: { email_verified: true, ...profile },
    } as Parameters<typeof callback>[0]);

    // The default mock is a verified password account with no Google link.
    await expect(attempt("person@example.test", {})).resolves.toBe(false);
    await expect(attempt("person@example.test", { hd: "other.test" })).resolves.toBe(false);
    await expect(attempt("person@example.test", { hd: "example.test" })).resolves.toBe(true);
    await expect(attempt("Person@Gmail.com", {})).resolves.toBe(true);
    expect(mocks.find).toHaveBeenLastCalledWith(expect.objectContaining({ where: { email: "person@gmail.com" } }));
  });

  it("keeps signing in a Google identity that is already linked, whatever its address", async () => {
    mocks.accountFind.mockResolvedValue({ id: "account_1" });
    const callback = config.callbacks!.signIn!;
    await expect(callback({
      user: { email: "person@example.test" }, account: { provider: "google", providerAccountId: "google-user" }, profile: { email_verified: true },
    } as Parameters<typeof callback>[0])).resolves.toBe(true);
  });

  it("still links Google to an existing account that has no password", async () => {
    mocks.find.mockResolvedValue({ passwordHash: null, emailVerified: new Date() });
    const callback = config.callbacks!.signIn!;
    await expect(callback({
      user: { email: "person@example.test" }, account: { provider: "google", providerAccountId: "google-user" }, profile: { email_verified: true },
    } as Parameters<typeof callback>[0])).resolves.toBe(true);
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
