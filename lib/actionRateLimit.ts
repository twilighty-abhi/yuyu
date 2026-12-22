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
 * Charges `weight` more units of a per-user limit (the same key as
 * `isUserRateLimited`) in one atomic step, for requests that carry many items
 * (offline check-in sync). Returns how many of those units still fit in the
 * caller's allowance, from 0 to `weight`; 0 when nothing could be recorded.
 */
export async function chargeUserRateLimit(bucket: Bucket, userId: string, weight: number): Promise<number> {
  if (weight <= 0) return 0;
  const hit = await recordRateLimitHit(bucket, `user:${fingerprint(userId)}`, weight);
  if (!hit) return 0;
  return Math.max(0, Math.min(weight, hit.max - (hit.count - weight)));
}

/**
 * Event-group bookings per client address, weighted by the registrations a
 * booking asks for (`groupBookingPlacesIp`), on top of the per-request
 * `rsvpIp`/`rsvpEmail` limits. Returns true when limited.
 */
export async function isGroupBookingRateLimited(registrations: number) {
  const ip = getClientIpFromHeaders(await headers());
  const hit = await recordRateLimitHit("groupBookingPlacesIp", `ip:${ip}`, registrations);
  return !hit || hit.count > hit.max;
}
