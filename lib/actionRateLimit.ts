import "server-only";

import crypto from "crypto";
import { headers } from "next/headers";
import {
  checkRateLimitById,
  checkPassManageLinkRateLimit,
  checkRegistrationRateLimit,
  getClientIpFromHeaders,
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
