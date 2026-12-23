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
const auditCreate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { user: { findUnique: mocks.find }, account: { findUnique: mocks.accountFind }, auditEvent: { create: auditCreate }, $transaction: (run: (tx: unknown) => unknown) => run({ auditEvent: { create: auditCreate } }) } }));
vi.mock("bcryptjs", () => ({ default: { compare: mocks.compare } }));
vi.mock("@/lib/actionRateLimit", () => ({ checkSignInRateLimit: mocks.limit }));
vi.mock("@/lib/mfa", () => ({ consumeMfaCode: mocks.consume, consumeRecoveryCode: mocks.recovery, decryptMfaSecret: () => "synthetic-seed" }));
vi.mock("@/lib/mfaLockout", () => ({ attemptSecondFactor: mocks.attempt }));
vi.mock("@/lib/instanceSettings", () => ({ getGoogleSsoSettings: async () => null, isNewUserRegistrationEnabled: mocks.registrationEnabled }));
// The recorded sign-ins themselves are covered by web-session.test.ts and the session-hygiene integration test.
const web = vi.hoisted(() => ({ start: vi.fn(), live: vi.fn(), end: vi.fn(), cookieSet: vi.fn(), cookieDelete: vi.fn(), jar: [] as { name: string; value: string }[], log: vi.fn() }));
vi.mock("@/lib/webSession", async (original) => ({ ...(await original<typeof import("@/lib/webSession")>()), startWebSession: web.start, isWebSessionLive: web.live, endWebSession: web.end }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: web.cookieSet, delete: web.cookieDelete, get: (name: string) => web.jar.find((cookie) => cookie.name === name), getAll: () => web.jar }),
}));
vi.mock("@/lib/opsAlerts", () => ({ logOpsError: web.log }));
import "@/lib/auth";
let config: NextAuthConfig;
beforeEach(async () => {
  vi.clearAllMocks();
  config = await (mocks.config as () => Promise<NextAuthConfig>)();
  mocks.limit.mockResolvedValue({ limited: false, accountLimitTripped: false });
  mocks.compare.mockResolvedValue(true);
  mocks.find.mockResolvedValue({ id: "user_1", email: "person@example.test", emailVerified: new Date(), passwordHash: "hash", sessionVersion: 2, accounts: [] });
  mocks.accountFind.mockResolvedValue(null);
  mocks.registrationEnabled.mockResolvedValue(true);
  web.start.mockResolvedValue("session_1");
  web.jar = [];
  web.live.mockResolvedValue(true);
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
    expect(mocks.limit).toHaveBeenCalledWith("person@example.test", { knownDevice: false });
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
  it("records every sign-in and puts its id into the JWT", async () => {
    const token = await jwt({ token: {}, user: { id: "user_1", sessionVersion: 2 } });
    expect(token).toMatchObject({ sub: "user_1", sessionVersion: 2, sessionRevoked: false, sessionId: "session_1" });
    expect(web.start).toHaveBeenCalledExactlyOnceWith("user_1");
    // A sign-in that lost the race against a revocation records nothing.
    web.start.mockClear();
    expect(await jwt({ token: {}, user: { id: "user_1", sessionVersion: 1 } })).toBeNull();
    expect(web.start).not.toHaveBeenCalled();
  });
  it("honours a JWT only while its sign-in is still recorded at the same session version", async () => {
    const token = { sub: "user_1", sessionVersion: 2, sessionId: "session_1" };
    expect(await jwt({ token })).toEqual(token);
    expect(web.live).toHaveBeenCalledExactlyOnceWith("session_1", "user_1", 2);
    // Signed out, revoked, past its fixed end, or the user is gone.
    web.live.mockResolvedValue(false);
    expect(await jwt({ token })).toBeNull();
    // One lookup per request, inside isWebSessionLive; no separate user query.
    expect(mocks.find).not.toHaveBeenCalled();
  });
  it("clears a session marked revoked without a lookup", async () => {
    expect(await jwt({ token: { sub: "user_1", sessionVersion: 2, sessionId: "session_1", sessionRevoked: true } })).toBeNull();
    expect(web.live).not.toHaveBeenCalled();
  });
  it("does not let session updates renew authentication freshness", async () => {
    const token = { sub: "user_1", sessionVersion: 2, sessionId: "session_1", authenticatedAt: 123 };
    expect(await jwt({ token, trigger: "update", session: { authenticatedAt: Date.now(), sessionVersion: 99 } })).toEqual(token);
  });
  it("ends the recorded sign-in and drops the super-admin proof cookie on sign-out", async () => {
    const signOut = config.events!.signOut! as (message: unknown) => Promise<void>;
    await signOut({ token: { sub: "user_1", sessionId: "session_1" } });
    expect(web.end).toHaveBeenCalledExactlyOnceWith("session_1");
    expect(web.cookieSet).toHaveBeenCalledWith("yuyu.super-admin-mfa.v1", "", expect.objectContaining({ path: "/super-admin", maxAge: 0, httpOnly: true }));
    // An unreadable cookie gives Auth.js no token; nothing to end, nothing thrown.
    await signOut({ token: null });
    expect(web.end).toHaveBeenLastCalledWith(undefined);
  });
  it("reports a sign-out whose session row could not be deleted, after one retry", async () => {
    const signOut = config.events!.signOut! as (message: unknown) => Promise<void>;
    web.end.mockRejectedValueOnce(new Error("db blip"));
    await signOut({ token: { sub: "user_1", sessionId: "session_1" } });
    expect(web.end).toHaveBeenCalledTimes(2);
    expect(web.log).not.toHaveBeenCalled();
    web.end.mockRejectedValueOnce(new Error("db down")).mockRejectedValueOnce(new Error("db down"));
    await signOut({ token: { sub: "user_1", sessionId: "session_1" } });
    expect(web.log).toHaveBeenCalledExactlyOnceWith("[auth] Could not end a web session at sign-out", expect.objectContaining({ level: "error", source: "auth" }));
  });
  it("remembers the browser after a sign-in and drops a leftover unprefixed session cookie on HTTPS", async () => {
    vi.stubEnv("AUTH_SECRET", "a".repeat(40));
    vi.stubEnv("AUTH_URL", "https://events.example.test");
    web.jar = [{ name: "yuyu.session-token.v2", value: "old" }, { name: "yuyu.session-token.v2.1", value: "old" }, { name: "theme", value: "dark" }];
    const signIn = config.events!.signIn! as (message: unknown) => Promise<void>;
    await signIn({ user: { id: "user_1", email: "person@example.test" }, account: { provider: "credentials" } });
    vi.unstubAllEnvs();
    expect(web.cookieSet).toHaveBeenCalledWith("__Host-yuyu.known-device.v1", expect.stringMatching(/^[\w-]+\.[\w-]+$/), expect.objectContaining({ httpOnly: true, secure: true, path: "/" }));
    expect(web.cookieDelete.mock.calls.map(([name]) => name)).toEqual(["yuyu.session-token.v2", "yuyu.session-token.v2.1"]);
  });
  it("sets the session lifetime and cookie name on purpose", async () => {
    const factory = mocks.config as () => Promise<NextAuthConfig>;
    expect(config.session).toEqual({ strategy: "jwt", maxAge: 14 * 24 * 60 * 60 });
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    expect((await factory()).cookies?.sessionToken).toEqual({ name: "yuyu.session-token.v2" });
    vi.stubEnv("AUTH_URL", "https://events.example.test");
    const https = await factory();
    vi.unstubAllEnvs();
    expect(https.cookies?.sessionToken).toEqual({ name: "__Host-yuyu.session-token.v2", options: { httpOnly: true, sameSite: "lax", path: "/", secure: true } });
  });
  it("rejects linking Google to an unverified pre-registered password", async () => {
    mocks.find.mockResolvedValue({ passwordHash: "attacker-hash", emailVerified: null, accounts: [] });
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

  it("refuses a different Google identity for a Google-only account unless Google is authoritative for the address", async () => {
    mocks.find.mockResolvedValue({ passwordHash: null, emailVerified: new Date(), accounts: [{ id: "account_other" }] });
    const callback = config.callbacks!.signIn!;
    const attempt = (email: string, profile: Record<string, unknown>) => callback({
      user: { email }, account: { provider: "google", providerAccountId: "google-user-new" }, profile: { email_verified: true, ...profile },
    } as Parameters<typeof callback>[0]);
    await expect(attempt("person@example.test", {})).resolves.toBe(false);
    await expect(attempt("person@example.test", { hd: "example.test" })).resolves.toBe(true);
  });

  it("still links Google to an existing account that has no password", async () => {
    mocks.find.mockResolvedValue({ passwordHash: null, emailVerified: new Date(), accounts: [] });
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
