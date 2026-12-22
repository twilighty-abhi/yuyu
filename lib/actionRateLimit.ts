import "server-only";

import crypto from "crypto";
import { headers } from "next/headers";
import {
  checkRateLimitById,
  checkPassManageLinkRateLimit,
  checkRegistrationRateLimit,
  getClientIpFromHeaders,
  recordRateLimitHit,
  type Bucket,
} from "@/lib/rateLimit";

function fingerprint(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/**
 * Rate-limit Server Actions as well as Route Handlers. The account subject is
 * hashed before it reaches Redis so operational stores do not contain emails.
 */
export async function isActionRateLimited(bucket: Bucket, subject?: string) {
  const requestHeaders = await headers();
  const ip = getClientIpFromHeaders(requestHeaders);
  const keys = [`ip:${ip}`];
  if (subject?.trim()) keys.push(`subject:${fingerprint(subject.trim().toLowerCase())}`);

  const checks = await Promise.all(keys.map((key) => checkRateLimitById(bucket, key)));
  return checks.some((allowed) => !allowed);
}

/** Public sign-up limits for a Server Action: `rsvpIp` per client address and `rsvpEmail` per email. */
export async function isRegistrationRateLimited(email?: string | null) {
  const ip = getClientIpFromHeaders(await headers());
  return !(await checkRegistrationRateLimit(ip, email));
}

/** Event-group manage-link emails: `passManageLinkIp` per client address and `passManageLinkEmail` per email. */
export async function isPassManageLinkRateLimited(email?: string | null) {
  const ip = getClientIpFromHeaders(await headers());
  return !(await checkPassManageLinkRateLimit(ip, email));
}

/**
 * A per-user limit with no IP key, for signed-in work that many people do
 * from one venue network at once (check-in desks). Only for authenticated
 * callers: anonymous requests keep their per-IP limits.
 */
export async function isUserRateLimited(bucket: Bucket, userId: string) {
  return !(await checkRateLimitById(bucket, `user:${fingerprint(userId)}`));
}

/**
 * Password sign-in limit for one normalised email address, shared by web and
 * mobile through lib/credentialsAuth.ts. Three keys are checked in order, and
 * a request refused by one is not counted against the next:
 *
 * 1. the client address across all accounts (`auth`);
 * 2. this client address against this account (`signInAccountClient`);
 * 3. the account across all client addresses (`signInAccount`).
 *
 * The account key is therefore reached only by requests that passed the two
 * address keys, so one address cannot fill it and close the account to its
 * owner. `accountLimitTripped` is true for the single request per window that
 * takes the account key over its limit; the caller audits it.
 */
export async function checkSignInRateLimit(email: string): Promise<{ limited: boolean; accountLimitTripped: boolean }> {
  const ip = getClientIpFromHeaders(await headers());
  const account = fingerprint(email.trim().toLowerCase());
  const refused = { limited: true, accountLimitTripped: false };

  if (!(await checkRateLimitById("auth", `ip:${ip}`))) return refused;
  if (!(await checkRateLimitById("signInAccountClient", `subject:${account}:ip:${ip}`))) return refused;
  // Null when nothing could be counted (production without Redis): fail closed.
  const accountKey = await recordRateLimitHit("signInAccount", `subject:${account}`);
  if (!accountKey) return refused;
  return { limited: accountKey.count > accountKey.max, accountLimitTripped: accountKey.count === accountKey.max + 1 };
}
