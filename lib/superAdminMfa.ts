import "server-only";

import crypto from "crypto";

export const SUPER_ADMIN_MFA_COOKIE = "yuyu.super-admin-mfa.v1";
export const SUPER_ADMIN_MFA_MAX_AGE_SECONDS = 10 * 60;

type SuperAdminMfaPayload = {
  userId: string;
  sessionVersion: number;
  /** When the web session that passed the step-up was signed in. A later sign-in needs its own proof. */
  authenticatedAt: number;
  expiresAt: number;
};

function signingKey() {
  const secret = process.env.AUTH_SECRET ?? "";
  if (secret.length < 32) throw new Error("AUTH_SECRET must be configured before verifying super-admin MFA.");
  return secret;
}

function signature(payload: string) {
  return crypto.createHmac("sha256", signingKey()).update(`super-admin-mfa:${payload}`).digest("base64url");
}

export function createSuperAdminMfaProof(userId: string, sessionVersion: number, authenticatedAt: number, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({
    userId,
    sessionVersion,
    authenticatedAt,
    expiresAt: now + SUPER_ADMIN_MFA_MAX_AGE_SECONDS * 1000,
  } satisfies SuperAdminMfaPayload)).toString("base64url");
  return `${payload}.${signature(payload)}`;
}

/**
 * `authenticatedAt` is the sign-in time of the session presenting the proof
 * (lib/auth.ts). The proof counts only for the sign-in that passed the
 * step-up, so it does not survive signing out and in again.
 */
export function hasValidSuperAdminMfaProof(
  value: string | undefined,
  userId: string,
  sessionVersion: number,
  authenticatedAt: number | undefined,
  now = Date.now(),
) {
  if (!value || typeof authenticatedAt !== "number" || !Number.isFinite(authenticatedAt)) return false;
  const [payload, providedSignature, ...extra] = value.split(".");
  if (!payload || !providedSignature || extra.length > 0) return false;
  const expectedSignature = signature(payload);
  const provided = Buffer.from(providedSignature);
  const expected = Buffer.from(expectedSignature);
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return false;

  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SuperAdminMfaPayload;
    return decoded.userId === userId && decoded.sessionVersion === sessionVersion && decoded.authenticatedAt === authenticatedAt && Number.isSafeInteger(decoded.expiresAt) && decoded.expiresAt > now;
  } catch {
    return false;
  }
}
