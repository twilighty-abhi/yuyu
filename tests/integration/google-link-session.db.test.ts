import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextAuthConfig } from "next-auth";
import { decode, encode } from "@auth/core/jwt";
// Auth.js's own callback logic, driven with the application's adapter and callbacks.
import { handleLoginOrRegister } from "../../node_modules/@auth/core/lib/actions/callback/handle-login.js";

/*
 * A Google OAuth callback that arrives with a Yuyu session cookie makes
 * Auth.js link an unlinked Google identity to the *session* user, whatever its
 * email. Auth.js decodes the cookie without the application's `jwt` callback,
 * so a cookie already revoked by a password change or "sign out everywhere"
 * still counts. The adapter must refuse any Google identity whose verified
 * email is not the target account's email; otherwise a copied cookie becomes
 * a permanent sign-in method and a fresh session.
 */

const mocks = vi.hoisted(() => ({ factory: null as unknown }));
vi.mock("next-auth", () => ({
  default: (factory: unknown) => { mocks.factory = factory; return {}; },
  CredentialsSignin: class extends Error {},
}));
vi.mock("next-auth/providers/google", () => ({ default: (options: object) => ({ id: "google", type: "oidc", ...options }) }));
vi.mock("next-auth/providers/credentials", () => ({ default: (options: object) => options }));
vi.mock("@/lib/opsAlerts", () => ({ logOpsError: vi.fn() }));
vi.mock("@/lib/instanceSettings", async (original) => ({
  ...(await original<typeof import("@/lib/instanceSettings")>()),
  getGoogleSsoSettings: async () => ({ clientId: "web.apps.googleusercontent.com", clientSecret: "test-secret" }),
  isNewUserRegistrationEnabled: async () => true,
}));

import "@/lib/auth";
import { authAdapter } from "@/lib/authAdapter";
import { revokeAllSessionsForUser } from "@/lib/core/accountSecurity";
import { prisma } from "@/lib/db";

const SESSION_COOKIE = "yuyu.session-token.v2";
const MAX_AGE = 30 * 24 * 60 * 60;
const suffix = randomUUID();
const victimEmail = `victim-${suffix}@example.test`;
const attackerEmail = `mallory-${suffix}@example.test`;
const attackerSub = `google-sub-mallory-${suffix}`;
const ownerSub = `google-sub-owner-${suffix}`;
let secret = "";
let victimId = "";

type Callbacks = NonNullable<NextAuthConfig["callbacks"]>;
const config = () => (mocks.factory as () => Promise<NextAuthConfig>)();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = <T,>(fn: T) => fn as unknown as (args: any) => Promise<any>;

/** An ID token as Auth.js hands it on after validating it; only the claims matter to the adapter. */
function idToken(claims: object) {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.synthetic-signature`;
}

function googleCallback(sessionCookie: string, sub: string, email: string) {
  const profile = { id: sub, email, name: "Google user", image: null };
  const account = { provider: "google", type: "oidc" as const, providerAccountId: sub, access_token: "at", id_token: idToken({ sub, email, email_verified: true }) };
  // Only the options Auth.js reads on this path; the cast stands in for its internal options type.
  const options = {
    adapter: authAdapter,
    jwt: { secret, encode, decode, maxAge: MAX_AGE },
    events: {},
    session: { strategy: "jwt", maxAge: MAX_AGE, generateSessionToken: () => randomUUID() },
    cookies: { sessionToken: { name: SESSION_COOKIE } },
    provider: { id: "google", type: "oidc", allowDangerousEmailAccountLinking: true, account: (tokens: object) => tokens },
  } as unknown as Parameters<typeof handleLoginOrRegister>[3];
  return {
    profile,
    account,
    run: () => handleLoginOrRegister(sessionCookie, profile as never, account as never, options),
  };
}
const NO_SESSION = "";

const linkedUser = async (sub: string) => (await prisma.account.findUnique({
  where: { provider_providerAccountId: { provider: "google", providerAccountId: sub } },
  select: { userId: true },
}))?.userId ?? null;

beforeAll(async () => {
  process.env.AUTH_SECRET = "integration-auth-secret-with-at-least-32-characters";
  secret = process.env.AUTH_SECRET;
  const victim = await prisma.user.create({ data: { email: victimEmail, emailVerified: new Date(), passwordHash: "not-a-real-hash" } });
  victimId = victim.id;
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { in: [victimEmail, attackerEmail] } } });
  await prisma.$disconnect();
});

describe.sequential("Google callback with an existing session cookie", () => {
  it("does not link a stranger's Google identity through a live session cookie", async () => {
    const callbacks = (await config()).callbacks as Callbacks;
    const issued = await call(callbacks.jwt)({ token: { sub: victimId }, user: { id: victimId, sessionVersion: 0 } });
    const cookie = await encode({ token: issued, secret, salt: SESSION_COOKIE, maxAge: MAX_AGE });

    const attempt = googleCallback(cookie, attackerSub, attackerEmail);
    expect(await call(callbacks.signIn)({ user: attempt.profile, account: attempt.account, profile: { email: attackerEmail, email_verified: true } })).toBe(true);
    await expect(attempt.run()).rejects.toThrow();
    expect(await linkedUser(attackerSub)).toBeNull();
  });

  it("does not revive a revoked session cookie through Google linking", async () => {
    const callbacks = (await config()).callbacks as Callbacks;
    const issued = await call(callbacks.jwt)({ token: { sub: victimId }, user: { id: victimId, sessionVersion: 0 } });
    const cookie = await encode({ token: issued, secret, salt: SESSION_COOKIE, maxAge: MAX_AGE });

    await revokeAllSessionsForUser(victimId);
    const stale = await decode({ token: cookie, secret, salt: SESSION_COOKIE });
    expect(await call(callbacks.jwt)({ token: stale })).toBeNull();

    await expect(googleCallback(cookie, attackerSub, attackerEmail).run()).rejects.toThrow();
    expect(await linkedUser(attackerSub)).toBeNull();
    expect(await prisma.account.count({ where: { userId: victimId } })).toBe(0);
  });

  it("still links the Google identity that owns the account's verified email", async () => {
    const result = await googleCallback(NO_SESSION, ownerSub, victimEmail.toUpperCase()).run();
    expect(result.user.id).toBe(victimId);
    expect(await linkedUser(ownerSub)).toBe(victimId);
    const row = await prisma.account.findFirstOrThrow({ where: { providerAccountId: ownerSub } });
    expect([row.access_token, row.refresh_token, row.id_token]).toEqual([null, null, null]);
  });

  it("still creates a separate account for a new Google identity without a session", async () => {
    const result = await googleCallback(NO_SESSION, attackerSub, attackerEmail).run();
    expect(result.user.id).not.toBe(victimId);
    expect(await linkedUser(attackerSub)).toBe(result.user.id);
  });
});
