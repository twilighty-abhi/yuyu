import "server-only";

import crypto from "node:crypto";

/*
 * The link e-mailed after certificate feedback sent with only an e-mail
 * address (docs/SECURITY.md, "Data privacy"). The answers are stored without
 * any identity; the link lets the owner of that inbox, and only them, attach
 * their registration to that one response and get the certificate. It is
 * signed with AUTH_SECRET (domain-separated) and carries no personal data:
 * the response id, the registration id and an expiry.
 */

export const FEEDBACK_CERTIFICATE_CLAIM_TTL_MS = 14 * 86_400_000;

export type FeedbackCertificateClaim = { responseId: string; rsvpId: string; expiresAt: number };

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function signingKey() {
  const secret = process.env.AUTH_SECRET ?? "";
  if (secret.length < 32) throw new Error("AUTH_SECRET must be configured before signing certificate links.");
  return secret;
}

function sign(payload: string) {
  return crypto.createHmac("sha256", signingKey()).update(`feedback-certificate-claim:${payload}`).digest("base64url");
}

/** A signed, expiring claim for one anonymous response and one registration. */
export function signFeedbackCertificateClaim(input: { responseId: string; rsvpId: string }, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ r: input.responseId, v: input.rsvpId, e: now + FEEDBACK_CERTIFICATE_CLAIM_TTL_MS })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** The claim when its signature is valid and it has not expired, else null. Never throws. */
export function readFeedbackCertificateClaim(value: unknown, now = Date.now()): FeedbackCertificateClaim | null {
  if (typeof value !== "string" || value.length > 400) return null;
  const [payload, signature, ...extra] = value.split(".");
  if (!payload || !signature || extra.length > 0) return null;
  try {
    const provided = Buffer.from(signature);
    const expected = Buffer.from(sign(payload));
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return null;
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { r?: unknown; v?: unknown; e?: unknown };
    if (typeof decoded.r !== "string" || !ID.test(decoded.r) || typeof decoded.v !== "string" || !ID.test(decoded.v)) return null;
    if (typeof decoded.e !== "number" || !Number.isSafeInteger(decoded.e) || decoded.e <= now) return null;
    return { responseId: decoded.r, rsvpId: decoded.v, expiresAt: decoded.e };
  } catch {
    return null;
  }
}

/** Where the e-mailed link lands: a page that asks before attaching the registration. */
export function feedbackCertificateClaimPath(orgSlug: string, eventSlug: string, claim: string) {
  return `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventSlug)}/feedback/certificate?c=${encodeURIComponent(claim)}`;
}
