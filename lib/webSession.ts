import "server-only";

import crypto from "crypto";
import { prisma } from "@/lib/db";
import { isHttpsAuthUrl, sessionCookieName } from "@/lib/sessionCookieName";

/*
 * Server-side record of every web sign-in.
 *
 * Auth.js keeps the web session in an encrypted JWT cookie. On its own such a
 * cookie cannot be taken back: a copy stays valid until it expires, also after
 * the user signs out. Each JWT therefore names one row of the `Session` table
 * and is honoured only while that row exists (lib/auth.ts). Signing out
 * deletes the row. "Sign out everywhere", password changes and password
 * resets already delete every row of the user. The row's `expires` is the
 * fixed end of the sign-in; lib/retention.ts removes rows past it.
 *
 * Only a SHA-256 digest of the identifier is stored, like other tokens here.
 */

/** A web session ends after this long without a visit. Cookie and JWT lifetime; renewed on use. */
export const WEB_SESSION_IDLE_SECONDS = 14 * 24 * 60 * 60;

/** A web session ends this long after sign-in, however active it is. */
export const WEB_SESSION_ABSOLUTE_SECONDS = 30 * 24 * 60 * 60;

/**
 * Session cookie name and attributes. On an HTTPS deployment (always the case
 * in production, lib/env.ts) the name carries the `__Host-` prefix, so the
 * browser accepts it only with `Secure`, `Path=/` and no `Domain`: neither a
 * plain-HTTP response nor another site under the same parent domain can set or
 * replace it. The prefix and `Secure` are decided from the same value, because
 * browsers drop a prefixed cookie that is not `Secure`. Plain-HTTP development
 * and CI servers keep the unprefixed name.
 */
export function webSessionCookie(authUrl = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL) {
  if (!isHttpsAuthUrl(authUrl)) return { name: sessionCookieName(authUrl) };
  return {
    name: sessionCookieName(authUrl),
    options: { httpOnly: true, sameSite: "lax" as const, path: "/", secure: true },
  };
}

function digest(sessionId: string) {
  return crypto.createHash("sha256").update(`web-session:${sessionId}`).digest("hex");
}

/** Record a completed sign-in and return the identifier its JWT must carry. */
export async function startWebSession(userId: string, now = Date.now()): Promise<string> {
  const sessionId = crypto.randomBytes(32).toString("base64url");
  await prisma.session.create({
    data: { sessionToken: digest(sessionId), userId, expires: new Date(now + WEB_SESSION_ABSOLUTE_SECONDS * 1000) },
  });
  return sessionId;
}

/**
 * True while the sign-in behind a JWT is still recorded for that user (not
 * signed out, not revoked, not past its fixed end) and the user's session
 * version is the one in the JWT. One query; a deleted user has no rows.
 */
export async function isWebSessionLive(sessionId: unknown, userId: string, sessionVersion: unknown, now = Date.now()): Promise<boolean> {
  if (typeof sessionId !== "string" || !sessionId || typeof sessionVersion !== "number") return false;
  const row = await prisma.session.findFirst({
    where: { sessionToken: digest(sessionId), userId, expires: { gt: new Date(now) }, user: { sessionVersion } },
    select: { id: true },
  });
  return row !== null;
}

/** Sign-out: end this one sign-in for every copy of its cookie. Other devices and the mobile apps stay signed in. */
export async function endWebSession(sessionId: unknown): Promise<void> {
  if (typeof sessionId !== "string" || !sessionId) return;
  await prisma.session.deleteMany({ where: { sessionToken: digest(sessionId) } });
}
