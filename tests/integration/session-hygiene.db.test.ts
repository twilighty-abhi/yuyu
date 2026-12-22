/**
 * Web sessions against PostgreSQL: sign-out ends the signed-out session for
 * every copy of its cookie, other devices stay signed in, a session has a
 * fixed end, and the existing revocations still end everything. Drives the
 * real `jwt` callback and `signOut` event of lib/auth.ts, the way Auth.js
 * calls them, with the real lib/webSession.ts.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { NextAuthConfig } from "next-auth";

const captured = vi.hoisted(() => ({ factory: null as unknown, cookieSet: vi.fn() }));
vi.mock("next-auth", () => ({
  default: (factory: unknown) => { captured.factory = factory; return {}; },
  CredentialsSignin: class extends Error {},
}));
vi.mock("next-auth/providers/credentials", () => ({ default: (options: unknown) => options }));
vi.mock("next-auth/providers/google", () => ({ default: (options: unknown) => options }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: captured.cookieSet }), headers: async () => new Headers() }));
vi.mock("@/lib/googleSignIn", () => ({ loadGoogleSsoSettings: async () => null, evaluateGoogleSignIn: vi.fn() }));

import "@/lib/auth";
import { revokeAllSessionsForUser } from "@/lib/core/accountSecurity";
import { prisma } from "@/lib/db";
import { WEB_SESSION_ABSOLUTE_SECONDS } from "@/lib/webSession";

type Token = { sub?: string; sessionId?: string; sessionVersion?: number; authenticatedAt?: number; [key: string]: unknown };

const run = randomUUID().replace(/-/g, "").slice(0, 12);
const userIds: string[] = [];

async function createUser(label: string) {
  const user = await prisma.user.create({ data: { email: `session-hygiene-${label}-${run}@example.test`, emailVerified: new Date() } });
  userIds.push(user.id);
  return user;
}

async function callbacks() {
  const config = await (captured.factory as () => Promise<NextAuthConfig>)();
  const jwt = config.callbacks!.jwt! as unknown as (args: { token: Token; user?: { id: string; sessionVersion?: number } }) => Promise<Token | null>;
  const signOut = config.events!.signOut! as unknown as (message: { token: Token | null }) => Promise<void>;
  return {
    /** A completed sign-in: Auth.js calls `jwt` once with the user. */
    signIn: async (user: { id: string; sessionVersion: number }) => (await jwt({ token: {}, user }))!,
    /** Any later request: Auth.js calls `jwt` with the decoded cookie. A copy of the cookie decodes to the same token. */
    request: (token: Token) => jwt({ token: { ...token } }),
    /** POST /api/auth/signout: Auth.js passes the decoded cookie to the event, then clears it in that browser. */
    signOut: (token: Token) => signOut({ token: { ...token } }),
  };
}

const rows = (userId: string) => prisma.session.findMany({ where: { userId }, orderBy: { expires: "asc" } });

afterAll(async () => {
  await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("web session hygiene", () => {
  it("sign-out ends that session for every copy of its cookie and leaves other devices signed in", async () => {
    const { signIn, request, signOut } = await callbacks();
    const user = await createUser("signout");
    const laptop = await signIn(user);
    const tablet = await signIn(user);
    expect(laptop.sessionId).toBeTruthy();
    expect(tablet.sessionId).not.toBe(laptop.sessionId);
    expect(await request(laptop)).toMatchObject({ sub: user.id, sessionId: laptop.sessionId });

    // Only digests are stored, never the identifier that travels in the cookie.
    const stored = await rows(user.id);
    expect(stored).toHaveLength(2);
    expect(JSON.stringify(stored)).not.toContain(laptop.sessionId!);

    // Someone copies the laptop's cookie; then the user signs out on the laptop.
    const copiedCookie = { ...laptop };
    await signOut(laptop);

    expect(await request(copiedCookie)).toBeNull();
    expect(await request(laptop)).toBeNull();
    expect(await request(tablet)).toMatchObject({ sub: user.id, sessionId: tablet.sessionId });
    expect(await rows(user.id)).toHaveLength(1);
    // Sign-out is not "sign out everywhere": the session version is untouched.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).sessionVersion).toBe(0);
    expect(captured.cookieSet).toHaveBeenCalledWith("yuyu.super-admin-mfa.v1", "", expect.objectContaining({ path: "/super-admin", maxAge: 0 }));
  });

  it("gives a session a fixed end, however often it is used", async () => {
    const { signIn, request } = await callbacks();
    const user = await createUser("lifetime");
    const before = Date.now();
    const token = await signIn(user);
    const [row] = await rows(user.id);
    const lifetime = row.expires.getTime() - before;
    expect(lifetime).toBeGreaterThan((WEB_SESSION_ABSOLUTE_SECONDS - 60) * 1000);
    expect(lifetime).toBeLessThan((WEB_SESSION_ABSOLUTE_SECONDS + 60) * 1000);
    expect(await request(token)).not.toBeNull();

    // Thirty days later the same cookie, even if refreshed daily, is refused...
    await prisma.session.update({ where: { id: row.id }, data: { expires: new Date(Date.now() - 1000) } });
    expect(await request(token)).toBeNull();
    // ...and the retention pass (lib/retention.ts) selects the row for removal.
    expect(await prisma.session.count({ where: { userId: user.id, expires: { lt: new Date() } } })).toBe(1);
  });

  it("still ends every session on sign out everywhere, and for a deleted user", async () => {
    const { signIn, request } = await callbacks();
    const user = await createUser("revoke");
    const first = await signIn(user);
    const second = await signIn(user);

    await revokeAllSessionsForUser(user.id);
    expect(await request(first)).toBeNull();
    expect(await request(second)).toBeNull();
    expect(await rows(user.id)).toHaveLength(0);

    // A sign-in checked against the old session version cannot start a session after the revocation.
    expect(await signIn({ id: user.id, sessionVersion: 0 }).catch(() => null)).toBeNull();
    expect(await rows(user.id)).toHaveLength(0);
    const fresh = await signIn({ id: user.id, sessionVersion: 1 });
    expect(await request(fresh)).toMatchObject({ sub: user.id, sessionVersion: 1 });

    // A session version changed without touching the rows (MFA on or off) also ends the session.
    await prisma.user.update({ where: { id: user.id }, data: { sessionVersion: { increment: 1 } } });
    expect(await request(fresh)).toBeNull();

    const gone = await createUser("deleted");
    const orphan = await signIn(gone);
    await prisma.user.delete({ where: { id: gone.id } });
    expect(await request(orphan)).toBeNull();
  });

  it("refuses a cookie from before sign-ins were recorded and a sign-in id presented for another user", async () => {
    const { signIn, request } = await callbacks();
    const user = await createUser("legacy");
    const other = await createUser("other");
    // What a session cookie contained before this change: no sign-in id.
    expect(await request({ sub: user.id, sessionVersion: 0, authenticatedAt: Date.now(), sessionRevoked: false })).toBeNull();

    const token = await signIn(user);
    expect(await request({ ...token, sub: other.id })).toBeNull();
    expect(await request({ ...token, sessionId: "not-a-recorded-sign-in" })).toBeNull();
    expect(await request(token)).not.toBeNull();
  });
});
