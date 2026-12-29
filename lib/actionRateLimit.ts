import "server-only";

import crypto from "crypto";
import { headers } from "next/headers";
import {
  checkRateLimitById,
  checkPassManageLinkRateLimit,
  getClientIpFromHeaders,
  hasRateLimitRoom,
  registrationRateLimit,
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

/**
 * A limit for actions authorised by a high-entropy link token (a ticket) that
 * many guests use from one venue network at once: `bucket` per token, and the
 * separate, much wider `ipBucket` per client address. The token key bounds
 * one link; the address key only stops one client flooding, since guessing a
 * token is not practical. Both are hashed or address keys, never the token.
 */
export async function isTokenActionRateLimited(bucket: Bucket, ipBucket: Bucket, token: string) {
  const ip = getClientIpFromHeaders(await headers());
  const checks = await Promise.all([checkRateLimitById(ipBucket, `ip:${ip}`), checkRateLimitById(bucket, `token:${fingerprint(token.trim())}`)]);
  return checks.some((allowed) => !allowed);
}

/**
 * Public sign-up limits for a Server Action: `rsvpIp` per client address,
 * `rsvpEmail` per mailbox and the daily `rsvpIpDaily` cap. False when
 * allowed, otherwise the message to show (the daily cap says it lasts the day).
 */
/** `places`: the places the request takes (a parent and their children), each counted against the limits. */
export async function isRegistrationRateLimited(email?: string | null, places = 1): Promise<string | false> {
  const limit = await registrationRateLimit(getClientIpFromHeaders(await headers()), email, places);
  return limit.ok ? false : limit.message;
}

/** Event-group manage-link emails: `passManageLinkIp` per client address and `passManageLinkEmail` per email. */
export async function isPassManageLinkRateLimited(email?: string | null) {
  const ip = getClientIpFromHeaders(await headers());
  return !(await checkPassManageLinkRateLimit(ip, email));
}

/**
 * Account emails anyone can ask for by typing an address (password reset,
 * verification resend). The client address is counted on every request; the
 * mailbox is only checked here and counted with `recordMailboxEmail` once an
 * email was actually queued, so requests that send nothing (an unknown
 * address, links that are still live) never use up the owner's own budget.
 * Returns true when limited.
 */
export async function isMailboxEmailRateLimited(bucket: Bucket, mailbox: string) {
  const ip = getClientIpFromHeaders(await headers());
  if (!(await checkRateLimitById(bucket, `ip:${ip}`))) return true;
  return !(await hasRateLimitRoom(bucket, `subject:${fingerprint(mailbox.trim().toLowerCase())}`));
}

/** One email queued to `mailbox` under `bucket` (see isMailboxEmailRateLimited). Best effort. */
export async function recordMailboxEmail(bucket: Bucket, mailbox: string) {
  await recordRateLimitHit(bucket, `subject:${fingerprint(mailbox.trim().toLowerCase())}`).catch(() => null);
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
 * The client key for one account's password sign-in. IPv6 is grouped by /48
 * here rather than the usual /64 (lib/rateLimit.ts), so one routed /48 counts
 * as a single client against one account.
 */
function signInClientKey(ip: string) {
  return ip.endsWith("::/64") ? `${ip.split(":").slice(0, 3).join(":")}::/48` : ip;
}

/**
 * Password sign-in limit for one normalised email address, shared by web and
 * mobile through lib/credentialsAuth.ts. Three keys are checked in order, and
 * a request refused by one is not counted against the next:
 *
 * 1. the client address across all accounts (`auth`);
 * 2. this client (IPv6 per /48) against this account (`signInAccountClient`);
 * 3. the account across all client addresses (`signInAccount`).
 *
 * The account key is therefore reached only by requests that passed the two
 * address keys, so one address cannot fill it. A browser that has signed in
 * to this account before (`knownDevice`, lib/knownDevice.ts) skips the account
 * key, so many addresses together cannot close the account to its owner
 * either. `accountLimitTripped` is true for the single request per window
 * that takes the account key over its limit; the caller audits it.
 */
export async function checkSignInRateLimit(
  email: string,
  options: { knownDevice?: boolean } = {},
): Promise<{ limited: boolean; accountLimitTripped: boolean }> {
  const ip = getClientIpFromHeaders(await headers());
  const account = fingerprint(email.trim().toLowerCase());
  const refused = { limited: true, accountLimitTripped: false };

  if (!(await checkRateLimitById("auth", `ip:${ip}`))) return refused;
  if (!(await checkRateLimitById("signInAccountClient", `subject:${account}:ip:${signInClientKey(ip)}`))) return refused;
  if (options.knownDevice) return { limited: false, accountLimitTripped: false };
  // Null when nothing could be counted (production without Redis): fail closed.
  const accountKey = await recordRateLimitHit("signInAccount", `subject:${account}`);
  if (!accountKey) return refused;
  return { limited: accountKey.count > accountKey.max, accountLimitTripped: accountKey.count === accountKey.max + 1 };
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
