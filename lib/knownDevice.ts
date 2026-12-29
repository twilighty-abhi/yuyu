import "server-only";

import crypto from "crypto";

/*
 * Browsers that have signed in to an account before (docs/SECURITY.md,
 * "Abuse protection").
 *
 * Password sign-in has an account-wide limit (`signInAccount`) that bounds a
 * guesser spread over many client addresses. Reaching it would also refuse the
 * owner's correct password, so a browser that has already completed a sign-in
 * to the account is exempt from that one key. It stays subject to the per-
 * address and per-(account, address) keys like everyone else.
 *
 * The proof is a signed HttpOnly cookie set after a successful web sign-in. It
 * lists up to five accounts as (account fingerprint, user id, sessionVersion)
 * entries; the fingerprint is a hash of the normalised email, never the email
 * itself. It grants nothing on its own: it only chooses which rate-limit keys
 * apply, and the caller confirms the user id still owns the email and the
 * version is still current before using it, so a password change or reset,
 * turning two-step verification on or off, or "sign out everywhere" retires it
 * like the app's device token. Entries written before the version was added
 * no longer count; the next sign-in on that browser writes a new one.
 */

const COOKIE = "yuyu.known-device.v1";
export const KNOWN_DEVICE_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;
const MAX_ACCOUNTS = 5;
const MAX_COOKIE_LENGTH = 2048;

type Entry = { a: string; u: string; v: number };
type Payload = { d: Entry[]; e: number };

/** Same name rule as the session cookie: `__Host-` on HTTPS (lib/webSession.ts). */
export function knownDeviceCookieName(authUrl = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL) {
  return authUrl?.trim().toLowerCase().startsWith("https://") ? `__Host-${COOKIE}` : COOKIE;
}

/** The account key also used by the sign-in limiter (lib/actionRateLimit.ts). */
export function accountFingerprint(email: string) {
  return crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 32);
}

function signingKey() {
  const secret = process.env.AUTH_SECRET ?? "";
  if (secret.length < 32) throw new Error("AUTH_SECRET must be configured before signing known-device proofs.");
  return secret;
}

function signature(payload: string) {
  return crypto.createHmac("sha256", signingKey()).update(`known-device:${payload}`).digest("base64url");
}

function read(value: string | undefined, now: number): Entry[] {
  if (!value || value.length > MAX_COOKIE_LENGTH) return [];
  const [payload, provided, ...extra] = value.split(".");
  if (!payload || !provided || extra.length > 0) return [];
  try {
    const expected = Buffer.from(signature(payload));
    const actual = Buffer.from(provided);
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return [];
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Payload;
    if (!Number.isSafeInteger(decoded.e) || decoded.e <= now || !Array.isArray(decoded.d)) return [];
    return decoded.d.filter((entry) => typeof entry?.a === "string" && typeof entry?.u === "string" && Number.isSafeInteger(entry?.v)).slice(0, MAX_ACCOUNTS);
  } catch {
    return [];
  }
}

/**
 * The user id and session version this browser signed in with for `email`, or
 * null. Signature and expiry are checked; ownership and the version are not.
 */
export function knownDeviceEntry(cookieValue: string | undefined, email: string, now = Date.now()): { userId: string; sessionVersion: number } | null {
  const account = accountFingerprint(email);
  const entry = read(cookieValue, now).find((item) => item.a === account);
  return entry ? { userId: entry.u, sessionVersion: entry.v } : null;
}

/** The cookie value after a successful sign-in: this account first, then up to four others already listed. */
export function knownDeviceCookieValue(previous: string | undefined, userId: string, email: string, sessionVersion: number, now = Date.now()) {
  const account = accountFingerprint(email);
  const entries = [{ a: account, u: userId, v: sessionVersion }, ...read(previous, now).filter((entry) => entry.a !== account && entry.u !== userId)].slice(0, MAX_ACCOUNTS);
  const payload = Buffer.from(JSON.stringify({ d: entries, e: now + KNOWN_DEVICE_MAX_AGE_SECONDS * 1000 } satisfies Payload)).toString("base64url");
  return `${payload}.${signature(payload)}`;
}

/** Cookie attributes; `Secure` and the `__Host-` prefix are decided together. */
export function knownDeviceCookieOptions(authUrl = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL) {
  const secure = Boolean(authUrl?.trim().toLowerCase().startsWith("https://"));
  return { httpOnly: true, sameSite: "lax" as const, secure, path: "/", maxAge: KNOWN_DEVICE_MAX_AGE_SECONDS };
}

/*
 * The mobile apps have no cookie jar shared with the browser, so they get the
 * same proof as a token (mobile contract 1.6.0): `ykd_` + payload + signature,
 * returned as `deviceToken` with every mobile `Session` and sent back on
 * password sign-in in the `X-Yuyu-Device-Token` header. Unlike the cookie it
 * names one account and that account's `sessionVersion`, so a password change,
 * password reset, turning two-step verification on or off, or "sign out
 * everywhere" retires every token issued before it. Signing out or revoking a
 * single mobile session does not (the app keeps its token across sign-out). It is a different HMAC domain from the cookie, so neither
 * can stand in for the other. Like the cookie it grants nothing on its own.
 */

const DEVICE_TOKEN_PREFIX = "ykd_";
const MAX_DEVICE_TOKEN_LENGTH = 512;

type DeviceTokenPayload = { a: string; u: string; v: number; e: number };

function deviceTokenSignature(payload: string) {
  return crypto.createHmac("sha256", signingKey()).update(`mobile-known-device:${payload}`).digest("base64url");
}

/** A device token for this account, valid for as long as the web cookie. Never log it. */
export function mobileDeviceToken(userId: string, email: string, sessionVersion: number, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({
    a: accountFingerprint(email),
    u: userId,
    v: sessionVersion,
    e: now + KNOWN_DEVICE_MAX_AGE_SECONDS * 1000,
  } satisfies DeviceTokenPayload)).toString("base64url");
  return `${DEVICE_TOKEN_PREFIX}${payload}.${deviceTokenSignature(payload)}`;
}

/**
 * The user id and session version a device token was issued for, if it is
 * genuine, unexpired and for `email`. The caller checks that the user still
 * owns the email and that the version is still current.
 */
export function readMobileDeviceToken(token: string | null | undefined, email: string, now = Date.now()): { userId: string; sessionVersion: number } | null {
  if (!token || token.length > MAX_DEVICE_TOKEN_LENGTH || !token.startsWith(DEVICE_TOKEN_PREFIX)) return null;
  const [payload, provided, ...extra] = token.slice(DEVICE_TOKEN_PREFIX.length).split(".");
  if (!payload || !provided || extra.length > 0) return null;
  try {
    const expected = Buffer.from(deviceTokenSignature(payload));
    const actual = Buffer.from(provided);
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<DeviceTokenPayload>;
    if (!Number.isSafeInteger(decoded.e) || (decoded.e as number) <= now) return null;
    if (typeof decoded.u !== "string" || !Number.isSafeInteger(decoded.v)) return null;
    if (decoded.a !== accountFingerprint(email)) return null;
    return { userId: decoded.u, sessionVersion: decoded.v as number };
  } catch {
    return null;
  }
}
