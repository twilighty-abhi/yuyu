import crypto from "crypto";
import type { NextRequest } from "next/server";
import Redis from "ioredis";
import { REDIS_FAIL_FAST_OPTIONS } from "@/lib/redisOptions";
import { looksLikeEmailAddress, mailboxKey } from "@/lib/mailboxKey";

export type Bucket =
  | "global"
  | "action"
  | "create"
  | "auth"
  | "signInAccountClient"
  | "signInAccount"
  | "signup"
  | "emailVerification"
  | "passwordReset"
  | "rsvp"
  | "rsvpIp"
  | "rsvpIpDaily"
  | "rsvpEmail"
  | "passManageLinkIp"
  | "passManageLinkEmail"
  | "feedback"
  | "upload"
  | "invite"
  | "broadcast"
  | "broadcastTest"
  | "broadcastDraft"
  | "checkin"
  | "checkinUser"
  | "checkinStation"
  | "globalVerified"
  | "actionVerified"
  | "verifiedIp"
  | "checkinStationPin"
  | "checkinStationPinFailures"
  | "search"
  | "apiRead"
  | "apiWrite"
  | "dataExport"
  | "ticketStatus"
  | "ticketEvents"
  | "shortLink"
  | "mobileAuth"
  | "mobileApi"
  | "clientError"
  | "webhookManage"
  | "webhookTest"
  | "attendanceCheckSend"
  | "attendanceCheckSettings"
  | "attendanceCheckLink"
  | "attendanceCheckReply";

const limits: Record<Bucket, { max: number; windowMs: number }> = {
  global: { max: 300, windowMs: 60_000 },
  action: { max: 180, windowMs: 60_000 },
  create: { max: 20, windowMs: 60 * 60_000 },
  auth: { max: 10, windowMs: 60_000 },
  // Password sign-in, web and mobile (checkSignInRateLimit in
  // lib/actionRateLimit.ts), on top of `auth` per client address. First: one
  // client address against one account.
  signInAccountClient: { max: 10, windowMs: 10 * 60_000 },
  // Then: one account across all client addresses. A single address adds at
  // most 10 per 10 minutes (60 an hour), so it takes at least ten addresses to
  // reach this within the hour and many more to hold an account closed.
  signInAccount: { max: 600, windowMs: 60 * 60_000 },
  signup: { max: 5, windowMs: 60 * 60_000 },
  emailVerification: { max: 5, windowMs: 60 * 60_000 },
  passwordReset: { max: 5, windowMs: 60 * 60_000 },
  // Organiser attendee updates and cancelling by ticket link (per user or token, and per IP).
  rsvp: { max: 10, windowMs: 60_000 },
  // Public sign-ups (web form, POST /api/rsvp, mobile RSVP, crew link, and
  // event-group bookings): generous per address, because a school, college,
  // office or venue network puts many people behind one IP, and tight per
  // email, which is what actually stops one person flooding an event.
  rsvpIp: { max: 100, windowMs: 60_000 },
  // Guest sign-ups (an email typed on the form) per address per day: a busy
  // venue stays well under it, a script mailing strangers does not.
  rsvpIpDaily: { max: 1000, windowMs: 24 * 60 * 60_000 },
  // Per mailbox (`+tag` and Gmail dots ignored, lib/mailboxKey.ts).
  rsvpEmail: { max: 10, windowMs: 60_000 },
  // Event-group manage-link emails (lost pass, repeat registration): strict
  // per email, because each one goes to that inbox and rotates its link, and
  // generous per address, because a whole venue's families share one network.
  // Kept apart from `passwordReset` so neither can use up the other.
  passManageLinkIp: { max: 100, windowMs: 60 * 60_000 },
  passManageLinkEmail: { max: 5, windowMs: 60 * 60_000 },
  feedback: { max: 8, windowMs: 60_000 },
  // Shared by every image upload (covers, logos, speaker photos, sponsor logos,
  // media, certificates, crew photos). Building one event page can take dozens.
  upload: { max: 60, windowMs: 60 * 60_000 },
  invite: { max: 30, windowMs: 60 * 60_000 },
  broadcast: { max: 10, windowMs: 60 * 60_000 },
  // Tests only reach the organiser's own inbox; kept apart so testing never blocks the real send.
  broadcastTest: { max: 20, windowMs: 60 * 60_000 },
  // Draft autosave and discard in the Emails tab. Saves fire about 1.5s after
  // typing stops, so a steady writer stays well under this.
  broadcastDraft: { max: 60, windowMs: 60_000 },
  checkin: { max: 180, windowMs: 60_000 },
  // Event-day check-in (docs/SECURITY.md, "Rate limits"): a signed-in desk is
  // limited per user and an unlocked PIN station per device, never by the
  // venue IP that every gate device shares.
  checkinUser: { max: 300, windowMs: 60_000 },
  checkinStation: { max: 300, windowMs: 60_000 },
  // proxy.ts: requests that carry a verified session or station proof are
  // limited per user/device instead of the per-IP `global`/`action` buckets,
  // under a per-IP ceiling ten times the anonymous one.
  globalVerified: { max: 600, windowMs: 60_000 },
  actionVerified: { max: 360, windowMs: 60_000 },
  verifiedIp: { max: 3000, windowMs: 60_000 },
  checkinStationPin: { max: 5, windowMs: 60_000 },
  // Wrong station PINs per event from every address together (docs/SECURITY.md):
  // a PIN guess spread over many addresses still runs out. Only failures count,
  // and already-unlocked devices are not affected.
  checkinStationPinFailures: { max: 50, windowMs: 60 * 60_000 },
  search: { max: 60, windowMs: 60_000 },
  apiRead: { max: 600, windowMs: 60_000 },
  apiWrite: { max: 60, windowMs: 60_000 },
  dataExport: { max: 5, windowMs: 60 * 60_000 },
  // Public ticket check-in state. Attendees at one venue often share a NAT
  // address, so these stay generous while still bounding polling/reconnects.
  ticketStatus: { max: 120, windowMs: 60_000 },
  ticketEvents: { max: 60, windowMs: 60_000 },
  // Public short-link lookups. Kept tight so the code space cannot be scanned.
  shortLink: { max: 30, windowMs: 60_000 },
  // Mobile app token refreshes per IP (one per device every ~15 minutes;
  // generous because a venue's organisers often share one NAT address).
  mobileAuth: { max: 30, windowMs: 60_000 },
  // Authenticated mobile API requests per user, on top of the proxy IP limit.
  mobileApi: { max: 300, windowMs: 60_000 },
  // Browser crash reports forwarded to the operator alert webhook.
  clientError: { max: 10, windowMs: 60_000 },
  // Organisation webhook endpoint changes (create, edit, rotate, enable, delete).
  webhookManage: { max: 30, windowMs: 60_000 },
  // Webhook test sends and manual redeliveries each make an outbound request.
  webhookTest: { max: 20, windowMs: 60 * 60_000 },
  // Attendance confirmation (docs/FEATURES.md): organiser sends and reminders
  // queue one email per guest, so they share a tight hourly budget.
  attendanceCheckSend: { max: 10, windowMs: 60 * 60_000 },
  // The release-on-decline switch in the Emails tab.
  attendanceCheckSettings: { max: 30, windowMs: 60_000 },
  // Guests · People "Share attendance link": one guest per click, no email.
  attendanceCheckLink: { max: 60, windowMs: 10 * 60_000 },
  // Public replies on /attend/{token}, per link and per client address.
  attendanceCheckReply: { max: 10, windowMs: 60_000 },
};

// Local fallback store
type Entry = { count: number; resetAt: number };
const memoryStore = new Map<string, Entry>();

/** Connection states in which Redis is known to be unavailable right now. */
const UNAVAILABLE_STATES = new Set(["reconnecting", "close", "end"]);

let redisClient: Redis | null = null;
let isRedisDisabled = false;

function allowTestMemoryFallback() {
  return process.env.CI === "true" && process.env.ALLOW_INSECURE_PRODUCTION_TESTS === "1";
}

function getRedisClient(): Redis | null {
  if (isRedisDisabled) return null;
  if (redisClient) return redisClient;

  const redisUrl = process.env.REDIS_URL;
  if (redisUrl === "memory://" && allowTestMemoryFallback()) {
    isRedisDisabled = true;
    return null;
  }
  if (!redisUrl) {
    isRedisDisabled = true;
    return null;
  }

  try {
    redisClient = new Redis(redisUrl, REDIS_FAIL_FAST_OPTIONS);
    
    redisClient.on("error", () => {
      console.warn("[rateLimit] Redis client error");
    });
    
    return redisClient;
  } catch {
    console.error("[rateLimit] Redis client initialization failed");
    isRedisDisabled = true;
    return null;
  }
}

function keyFor(bucket: Bucket, id: string) {
  return `ratelimit:${bucket}:${id}`;
}

export function getClientIp(request: NextRequest): string {
  const configuredHeader = process.env.TRUSTED_PROXY_IP_HEADER;
  if (isTrustedProxyHeader(configuredHeader)) return readConfiguredIp(request.headers, configuredHeader);
  return "unknown";
}

export function getClientIpFromHeaders(headers: Headers): string {
  const configuredHeader = process.env.TRUSTED_PROXY_IP_HEADER;
  return isTrustedProxyHeader(configuredHeader) ? readConfiguredIp(headers, configuredHeader) : "unknown";
}

function isTrustedProxyHeader(value: string | undefined): value is "cf-connecting-ip" | "x-forwarded-for" | "x-real-ip" {
  return value === "cf-connecting-ip" || value === "x-forwarded-for" || value === "x-real-ip";
}

function readConfiguredIp(headers: Headers, header: "cf-connecting-ip" | "x-forwarded-for" | "x-real-ip") {
  const value = headers.get(header)?.trim();
  if (!value) return "unknown";
  return rateLimitAddress(header === "x-forwarded-for" ? value.split(",")[0]?.trim() || "unknown" : value);
}

/**
 * The rate-limit subject for a client address. IPv4 is used as is. An IPv6
 * client usually controls a whole /64 (one home or phone network), so it is
 * grouped by that prefix; otherwise one client could rotate through millions
 * of addresses to dodge every per-IP limit. IPv4-mapped IPv6 counts as IPv4.
 * Anything unparseable is returned unchanged.
 */
export function rateLimitAddress(value: string): string {
  const groups = expandIpv6(value);
  if (!groups) return value;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/** Parse an IPv6 address (optionally with a zone or embedded IPv4) into eight 16-bit groups. */
function expandIpv6(raw: string): number[] | null {
  let value = raw.trim();
  if (value.startsWith("[") && value.includes("]")) value = value.slice(1, value.indexOf("]"));
  value = value.split("%")[0] ?? "";
  if (!value.includes(":") || !/^[0-9a-fA-F:.]+$/.test(value)) return null;
  let tail: number[] = [];
  const ipv4 = value.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (ipv4) {
    const octets = ipv4[2]!.split(".").map(Number);
    if (octets.some((o) => o > 255)) return null;
    tail = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
    value = ipv4[1]!.endsWith("::") ? ipv4[1]! : ipv4[1]!.slice(0, -1);
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(":") : []).map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if ([...head, ...rest].some(Number.isNaN)) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return null;
  return [...head, ...Array<number>(8 - known).fill(0), ...rest, ...tail];
}

function incrementMemory(bucket: Bucket, id: string): number {
  const k = keyFor(bucket, id);
  const { windowMs } = limits[bucket];
  const now = Date.now();
  let entry = memoryStore.get(k);
  if (!entry || now >= entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
    memoryStore.set(k, entry);
  }
  entry.count += 1;
  return entry.count;
}

function peekMemory(bucket: Bucket, id: string): number {
  const entry = memoryStore.get(keyFor(bucket, id));
  return entry && Date.now() < entry.resetAt ? entry.count : 0;
}

function checkRateLimitMemory(bucket: Bucket, id: string): boolean {
  return incrementMemory(bucket, id) <= limits[bucket].max;
}

/** Returns true if the request is allowed; false if rate limited. */
export async function checkRateLimit(
  request: NextRequest,
  bucket: Bucket,
): Promise<boolean> {
  return checkRateLimitById(bucket, getClientIp(request));
}

/** Check a bucket using a privacy-safe, caller-provided subject key. */
export async function checkRateLimitById(bucket: Bucket, id: string): Promise<boolean> {
  const redis = getRedisClient();
  
  if (!redis) {
    if (process.env.NODE_ENV === "production" && !allowTestMemoryFallback()) return false;
    return checkRateLimitMemory(bucket, id);
  }

  const k = keyFor(bucket, id);
  const { max, windowMs } = limits[bucket];

  // While ioredis is between reconnect attempts, answer at once instead of
  // queueing behind the backoff (production fails closed, as below).
  if (UNAVAILABLE_STATES.has(redis.status)) {
    if (process.env.NODE_ENV === "production" && !allowTestMemoryFallback()) return false;
    return checkRateLimitMemory(bucket, id);
  }

  try {
    // Increment and expiry must be one Redis operation. A pipeline can leave
    // an unexpiring key behind if the process dies between INCR and PEXPIRE.
    const count = await redis.eval(
      "local c = redis.call('INCR', KEYS[1]); if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); end; return c",
      1,
      k,
      String(windowMs),
    );
    return Number(count) <= max;
  } catch {
    console.warn("[rateLimit] Redis check failed");
    if (process.env.NODE_ENV === "production" && !allowTestMemoryFallback()) return false;
    return checkRateLimitMemory(bucket, id);
  }
}

/**
 * Count-only-failures limits (the station PIN cap per event): check whether a
 * bucket still has room without using any of it. Fails closed in production
 * when Redis is unavailable, like `checkRateLimitById`.
 */
export async function hasRateLimitRoom(bucket: Bucket, id: string): Promise<boolean> {
  const redis = getRedisClient();
  const fallback = () => (process.env.NODE_ENV === "production" && !allowTestMemoryFallback() ? false : peekMemory(bucket, id) < limits[bucket].max);
  if (!redis || UNAVAILABLE_STATES.has(redis.status)) return fallback();
  try {
    const count = await redis.get(keyFor(bucket, id));
    return Number(count ?? 0) < limits[bucket].max;
  } catch {
    console.warn("[rateLimit] Redis check failed");
    return fallback();
  }
}

/**
 * Record one hit (a failure) against a bucket checked with `hasRateLimitRoom`.
 * Returns the new count and the bucket's limit, or null when nothing could be
 * recorded (production without Redis, which `hasRateLimitRoom` already refuses).
 */
export async function recordRateLimitHit(bucket: Bucket, id: string): Promise<{ count: number; max: number } | null> {
  const { max, windowMs } = limits[bucket];
  const redis = getRedisClient();
  const fallback = () => (process.env.NODE_ENV === "production" && !allowTestMemoryFallback() ? null : { count: incrementMemory(bucket, id), max });
  if (!redis || UNAVAILABLE_STATES.has(redis.status)) return fallback();
  try {
    const count = await redis.eval(
      "local c = redis.call('INCR', KEYS[1]); if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); end; return c",
      1,
      keyFor(bucket, id),
      String(windowMs),
    );
    return { count: Number(count), max };
  } catch {
    console.warn("[rateLimit] Redis check failed");
    return fallback();
  }
}

/** A privacy-safe rate-limit subject for an email or account value (never stored raw in Redis). */
export function rateLimitSubject(value: string) {
  return `subject:${crypto.createHash("sha256").update(value.trim().toLowerCase()).digest("hex").slice(0, 32)}`;
}

/**
 * Public sign-up limits (docs/SECURITY.md): `rsvpIp` per client address and
 * `rsvpEmail` per normalised email. Every public registration path uses this,
 * so one network can register many different people while one email can't
 * flood an event. Returns true if allowed.
 */
export async function checkRegistrationRateLimit(ip: string, email: string | null | undefined): Promise<boolean> {
  return (await registrationRateLimit(ip, email)).ok;
}

/** What a refused sign-up tells the person: the per-minute limits pass quickly, the daily cap does not. */
export const REGISTRATION_MINUTE_LIMIT_MESSAGE = "Too many registration attempts. Please try again shortly.";
export const REGISTRATION_DAILY_LIMIT_MESSAGE = "Too many registrations from this network today. Please try again later, or ask the organiser to add you.";

export type RegistrationLimit = { ok: true } | { ok: false; window: "minute" | "day"; message: string; retryAfterSeconds: number };

/**
 * As checkRegistrationRateLimit, saying which limit refused. Per mailbox, so
 * `name+1@…`, `name+2@…` (and Gmail dot variants) share one limit; then a
 * daily cap per address on guest sign-ups, used only when the per-minute
 * limits allowed the request.
 */
export async function registrationRateLimit(ip: string, email: string | null | undefined): Promise<RegistrationLimit> {
  const checks = [checkRateLimitById("rsvpIp", `ip:${ip}`)];
  if (email?.trim()) checks.push(checkRateLimitById("rsvpEmail", rateLimitSubject(mailboxKey(email))));
  if (!(await Promise.all(checks)).every(Boolean)) return { ok: false, window: "minute", message: REGISTRATION_MINUTE_LIMIT_MESSAGE, retryAfterSeconds: 60 };
  if (email && looksLikeEmailAddress(email) && !(await checkRateLimitById("rsvpIpDaily", `ip:${ip}`))) {
    return { ok: false, window: "day", message: REGISTRATION_DAILY_LIMIT_MESSAGE, retryAfterSeconds: await rateLimitResetSeconds("rsvpIpDaily", `ip:${ip}`) };
  }
  return { ok: true };
}

/** Seconds until a bucket's current window ends (at most the window; the window itself when unknown). */
async function rateLimitResetSeconds(bucket: Bucket, id: string): Promise<number> {
  const windowSeconds = Math.ceil(limits[bucket].windowMs / 1000);
  const redis = getRedisClient();
  if (redis && !UNAVAILABLE_STATES.has(redis.status)) {
    try {
      const ttl = await redis.pttl(keyFor(bucket, id));
      if (ttl > 0) return Math.min(windowSeconds, Math.ceil(ttl / 1000));
    } catch {
      // Fall back to the window below.
    }
  }
  const entry = memoryStore.get(keyFor(bucket, id));
  return entry && entry.resetAt > Date.now() ? Math.min(windowSeconds, Math.ceil((entry.resetAt - Date.now()) / 1000)) : windowSeconds;
}

/**
 * Event-group manage-link emails (docs/SECURITY.md): `passManageLinkIp` per
 * client address and `passManageLinkEmail` per normalised email. Returns true
 * if allowed. lib/core/groupPasses.ts also sends at most one link per booking
 * an hour.
 */
export async function checkPassManageLinkRateLimit(ip: string, email: string | null | undefined): Promise<boolean> {
  const checks = [checkRateLimitById("passManageLinkIp", `ip:${ip}`)];
  if (email?.trim()) checks.push(checkRateLimitById("passManageLinkEmail", rateLimitSubject(email)));
  const results = await Promise.all(checks);
  return results.every(Boolean);
}
