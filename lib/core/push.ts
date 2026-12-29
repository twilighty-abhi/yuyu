import "server-only";

import { BroadcastAttendanceFilter, Prisma, RsvpStatus } from "@prisma/client";
import type { ActionResult } from "@/app/actions/org";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { z } from "@/lib/zod";
import { describeBrowser, webPushSubscriptionSchema, WEB_PUSH_ENDPOINT_MAX } from "@/lib/push/endpoint";
import { encryptAppPushToken, encryptWebPushSubscription, pushEndpointHash } from "@/lib/push/secrets";
import { getWebPushPublicKey } from "@/lib/push/settings";
import { enabledPushPlatforms, isPushEnabled } from "@/lib/push/appSettings";
import { appDeviceLabel, appPushRegistrationSchema, appPushTokenDigestInput, normaliseAppPushToken, type AppPushPlatform } from "@/lib/push/appDevice";
import { normaliseMutedCategories, PUSH_CATEGORIES, TICKET_PUSH_CATEGORIES, type PushCategory } from "@/lib/push/categories";
import { countPushAudience, queuePush, type PushAudience } from "@/lib/push/queue";
import { eventPagePath } from "@/lib/push/notify";
import { EVENT_PUSH_MESSAGE_MAX } from "@/lib/push/kinds";
import { broadcastIdempotencyKeySchema } from "@/lib/validators";
import { startOutboxWorker } from "@/lib/outboxWorker";

/*
 * Push notification devices and the organiser's "Send push" (roadmap 5.4,
 * docs/PUSH_NOTIFICATIONS.md). Shared by the Server Actions in
 * app/actions/push.ts and the mobile API (/api/mobile/v1/me/push-devices).
 *
 * Who owns a device:
 * - a signed-in person: their own account's devices only. A browser that
 *   another account had subscribed becomes this account's (the other
 *   account's row is deleted), so a shared computer never pushes one
 *   person's notices to the next;
 * - the Yuyu app, through a mobile session: that account's devices. A phone
 *   is tied to the app session that registered it, so signing the app out
 *   (or "sign out everywhere") deletes it, and a phone that signs in to
 *   another account becomes that account's, like a browser;
 * - a guest without an account, through their ticket link: devices of that
 *   one registration only, while it is not declined and its event has not
 *   ended. A ticket that belongs to an account uses the account's devices.
 *
 * Endpoints are validated against the browsers' push services, encrypted at
 * rest and never returned; devices are identified to the browser by id, and
 * "this browser" by the browser re-sending its own endpoint, which only it
 * holds. Device changes are personal preferences and not audited; an
 * organiser's send is audited with counts only.
 */

export type PushDeviceDto = {
  id: string;
  label: string | null;
  platform: string;
  createdAt: string;
  lastSuccessAt: string | null;
  mutedCategories: PushCategory[];
};

const MAX_ACCOUNT_DEVICES = 20;
const MAX_TICKET_DEVICES = 5;
const TICKET_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const OFF = "Push notifications are not available on this site.";
const NOT_FOUND = "Registration not found.";

const categoriesSchema = z.array(z.enum(PUSH_CATEGORIES)).max(PUSH_CATEGORIES.length);
const endpointSchema = z.string().trim().min(1).max(WEB_PUSH_ENDPOINT_MAX);
const subscribeSchema = z.object({ subscription: webPushSubscriptionSchema, mutedCategories: categoriesSchema.optional() }).strict();
const endpointInputSchema = z.object({ endpoint: endpointSchema }).strict();
const deviceIdSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const removeAccountSchema = z.union([z.object({ deviceId: deviceIdSchema }).strict(), endpointInputSchema]);
const accountCategoriesSchema = z.object({ deviceId: deviceIdSchema, mutedCategories: categoriesSchema }).strict();
const ticketCategoriesSchema = z.object({ endpoint: endpointSchema, mutedCategories: categoriesSchema }).strict();

function toDto(row: { id: string; label: string | null; platform: string; createdAt: Date; lastSuccessAt: Date | null; mutedCategories: string[] }): PushDeviceDto {
  return {
    id: row.id,
    label: row.label,
    platform: row.platform,
    createdAt: row.createdAt.toISOString(),
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
    mutedCategories: normaliseMutedCategories(row.mutedCategories),
  };
}

const deviceSelect = { id: true, label: true, platform: true, createdAt: true, lastSuccessAt: true, mutedCategories: true } as const;

/* ---------- Signed-in accounts ---------- */

/**
 * A device subscribed before the account's last session change (password
 * change or reset, MFA on or off, email change, "sign out everywhere") is
 * off: the queue and the worker skip it, so it is not listed either. The
 * browser itself can turn it back on (findAccountPushDevice) once someone
 * signs in there again.
 */
function currentDevices(sessionVersion: number, now = new Date()): Prisma.PushSubscriptionWhereInput {
  return {
    AND: [
      { OR: [{ sessionVersion: null }, { sessionVersion }] },
      // An app device lasts as long as the app session that registered it.
      { OR: [{ mobileSessionId: null }, { mobileSession: { revokedAt: null, refreshExpiresAt: { gt: now } } }] },
    ],
  };
}

export async function listAccountPushDevices(userId: string): Promise<PushDeviceDto[]> {
  return (await listAccountPushDeviceRows(userId)).map(toDto);
}

async function listAccountPushDeviceRows(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { sessionVersion: true, deleteScheduledAt: true } });
  if (!user || user.deleteScheduledAt) return [];
  return prisma.pushSubscription.findMany({
    where: { userId, ...currentDevices(user.sessionVersion) },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: { ...deviceSelect, mobileSessionId: true },
    take: MAX_ACCOUNT_DEVICES,
  });
}

/** The account's devices for the app, marking the ones the calling app session registered. */
export async function listAppPushDevices(userId: string, mobileSessionId: string): Promise<Array<PushDeviceDto & { thisApp: boolean }>> {
  return (await listAccountPushDeviceRows(userId)).map((row) => ({ ...toDto(row), thisApp: row.mobileSessionId === mobileSessionId }));
}

/** Subscribes this browser for the signed-in account, or refreshes it. */
export async function subscribeAccountPushDevice(userId: string, input: unknown, meta: { userAgent?: string | null } = {}): Promise<ActionResult<{ device: PushDeviceDto }>> {
  if (!(await getWebPushPublicKey())) return { ok: false, error: OFF };
  const parsed = subscribeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message === "This browser's push service is not supported." ? "This browser's push service is not supported." : "Invalid subscription." };
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { sessionVersion: true, deleteScheduledAt: true } });
  if (!user || user.deleteScheduledAt) return { ok: false, error: "You must be signed in." };
  const endpointHash = pushEndpointHash(parsed.data.subscription.endpoint);
  const data = {
    endpointEncrypted: encryptWebPushSubscription(parsed.data.subscription),
    sessionVersion: user.sessionVersion,
    label: describeBrowser(meta.userAgent),
    failureCount: 0,
  };
  const device = await prisma.$transaction(async (tx) => {
    // The browser now belongs to this account.
    await tx.pushSubscription.deleteMany({ where: { endpointHash, userId: { not: null, notIn: [userId] } } });
    const saved = await tx.pushSubscription.upsert({
      where: { endpointHash_userId: { endpointHash, userId } },
      create: { userId, platform: "web", endpointHash, mutedCategories: normaliseMutedCategories(parsed.data.mutedCategories ?? []), ...data },
      update: { ...data, ...(parsed.data.mutedCategories ? { mutedCategories: normaliseMutedCategories(parsed.data.mutedCategories) } : {}) },
      select: deviceSelect,
    });
    // Keep the newest devices only.
    const extra = await tx.pushSubscription.findMany({ where: { userId }, orderBy: [{ updatedAt: "desc" }, { id: "asc" }], skip: MAX_ACCOUNT_DEVICES, select: { id: true } });
    if (extra.length) await tx.pushSubscription.deleteMany({ where: { id: { in: extra.map((row) => row.id) } } });
    return saved;
  });
  return { ok: true, data: { device: toDto(device) } };
}

/**
 * This browser's device for the account, found by the endpoint only the
 * browser holds. A device that went off with the account's last session
 * change is turned back on here: the browser is signed in to the account
 * again with the current session and still holds its subscription, which is
 * what subscribing again would prove (`refreshed` tells the page to reload
 * its device list).
 */
export async function findAccountPushDevice(userId: string, input: unknown): Promise<ActionResult<{ device: PushDeviceDto | null; refreshed: boolean }>> {
  const parsed = endpointInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { sessionVersion: true, deleteScheduledAt: true } });
  if (!user || user.deleteScheduledAt) return { ok: true, data: { device: null, refreshed: false } };
  const row = await prisma.pushSubscription.findUnique({
    where: { endpointHash_userId: { endpointHash: pushEndpointHash(parsed.data.endpoint), userId } },
    select: { ...deviceSelect, sessionVersion: true },
  });
  if (!row) return { ok: true, data: { device: null, refreshed: false } };
  if (row.sessionVersion === null || row.sessionVersion === user.sessionVersion) return { ok: true, data: { device: toDto(row), refreshed: false } };
  const updated = await prisma.pushSubscription.updateMany({
    where: { id: row.id, userId, sessionVersion: row.sessionVersion },
    data: { sessionVersion: user.sessionVersion, failureCount: 0 },
  });
  return { ok: true, data: { device: updated.count ? toDto(row) : null, refreshed: updated.count > 0 } };
}

export async function removeAccountPushDevice(userId: string, input: unknown): Promise<ActionResult<{ removed: number }>> {
  const parsed = removeAccountSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const where = "deviceId" in parsed.data ? { id: parsed.data.deviceId, userId } : { endpointHash: pushEndpointHash(parsed.data.endpoint), userId };
  const removed = await prisma.pushSubscription.deleteMany({ where });
  return { ok: true, data: { removed: removed.count } };
}

export async function setAccountPushCategories(userId: string, input: unknown): Promise<ActionResult<{ device: PushDeviceDto }>> {
  const parsed = accountCategoriesSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const updated = await prisma.pushSubscription.updateMany({ where: { id: parsed.data.deviceId, userId }, data: { mutedCategories: normaliseMutedCategories(parsed.data.mutedCategories) } });
  if (updated.count === 0) return { ok: false, error: "Device not found." };
  const row = await prisma.pushSubscription.findUniqueOrThrow({ where: { id: parsed.data.deviceId }, select: deviceSelect });
  return { ok: true, data: { device: toDto(row) } };
}

/* ---------- The Yuyu apps, through a mobile session ---------- */

const APP_OFF = "Push notifications for this app are not available on this site.";

/** Which app channels are on, for the app's settings screen. */
export async function appPushAvailability(): Promise<Record<AppPushPlatform, boolean>> {
  const platforms = await enabledPushPlatforms();
  return { android: platforms.includes("android"), ios: platforms.includes("ios") };
}

export type AppPushRegistrationResult =
  | { ok: true; data: { device: PushDeviceDto } }
  | { ok: false; error: string; code: "INVALID_REQUEST" | "UNAVAILABLE" | "UNAUTHENTICATED"; fieldErrors?: Record<string, string[]> };

/**
 * Registers this phone for the signed-in account, or refreshes it: the
 * platform's push token, tied to the app session that sent it. Idempotent
 * for the same token. A new token from the same app session replaces the
 * old one (tokens rotate); a token another account had registered becomes
 * this account's. `mutedCategories` is not taken here: a registration keeps
 * the device's choices, which the app changes with `setAccountPushCategories`.
 */
export async function registerAppPushDevice(userId: string, mobileSessionId: string, input: unknown, now = new Date()): Promise<AppPushRegistrationResult> {
  const parsed = appPushRegistrationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid device registration.", code: "INVALID_REQUEST" };
  const { platform } = parsed.data;
  const token = normaliseAppPushToken(platform, parsed.data.token);
  if (!token) return { ok: false, error: "Invalid device registration.", code: "INVALID_REQUEST", fieldErrors: { token: [platform === "ios" ? "Send the APNs device token as hex." : "Send the FCM registration token."] } };
  if (!(await enabledPushPlatforms()).includes(platform)) return { ok: false, error: APP_OFF, code: "UNAVAILABLE" };
  const session = await prisma.mobileSession.findFirst({
    where: { id: mobileSessionId, userId, revokedAt: null, refreshExpiresAt: { gt: now } },
    select: { sessionVersion: true, deviceName: true, user: { select: { sessionVersion: true, deleteScheduledAt: true } } },
  });
  if (!session || session.user.deleteScheduledAt || session.sessionVersion !== session.user.sessionVersion) return { ok: false, error: "Sign in again to continue.", code: "UNAUTHENTICATED" };
  const endpointHash = pushEndpointHash(appPushTokenDigestInput(platform, token));
  const data = {
    platform,
    mobileSessionId,
    endpointEncrypted: encryptAppPushToken(platform, token),
    sessionVersion: session.sessionVersion,
    label: appDeviceLabel(platform, parsed.data.deviceName || session.deviceName),
    failureCount: 0,
  };
  const device = await prisma.$transaction(async (tx) => {
    // The phone now belongs to this account. Kept on purpose rather than
    // refused (docs/PUSH_NOTIFICATIONS.md, "Ownership"): the token belongs to
    // the install, and a phone someone else now uses must stop showing the
    // earlier account's notices. Only the phone holds the token.
    await tx.pushSubscription.deleteMany({ where: { endpointHash, userId: { not: null, notIn: [userId] } } });
    const saved = await tx.pushSubscription.upsert({
      where: { endpointHash_userId: { endpointHash, userId } },
      create: { userId, endpointHash, ...data },
      update: data,
      select: deviceSelect,
    });
    // One token per app session: a rotated token replaces the old one.
    await tx.pushSubscription.deleteMany({ where: { mobileSessionId, id: { not: saved.id } } });
    const extra = await tx.pushSubscription.findMany({ where: { userId }, orderBy: [{ updatedAt: "desc" }, { id: "asc" }], skip: MAX_ACCOUNT_DEVICES, select: { id: true } });
    if (extra.length) await tx.pushSubscription.deleteMany({ where: { id: { in: extra.map((row) => row.id) } } });
    return saved;
  });
  return { ok: true, data: { device: toDto(device) } };
}

/* ---------- Guests without an account, by ticket link ---------- */

/**
 * The registration a ticket link may subscribe: a guest's own (no account),
 * not declined, for an event or series date that has not ended. Anything
 * else is "not found", so the link reveals nothing new.
 */
async function ticketRegistration(ticketToken: string, now = new Date()) {
  if (!TICKET_TOKEN.test(ticketToken)) return null;
  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken: ticketToken },
    select: { id: true, userId: true, status: true, event: { select: { endDateTime: true } }, eventInstance: { select: { endDateTime: true } } },
  });
  if (!rsvp || rsvp.userId || rsvp.status === RsvpStatus.REJECTED) return null;
  const ends = rsvp.event?.endDateTime ?? rsvp.eventInstance?.endDateTime;
  if (!ends || ends <= now) return null;
  return rsvp;
}

/** Whether a ticket page may offer notifications at all (the same rule the actions enforce). */
export async function ticketPushOffer(ticketToken: string, now = new Date()): Promise<{ publicKey: string } | null> {
  const publicKey = await getWebPushPublicKey();
  if (!publicKey) return null;
  return (await ticketRegistration(ticketToken, now)) ? { publicKey } : null;
}

function ticketCategories(values: readonly string[] | undefined): PushCategory[] {
  return normaliseMutedCategories((values ?? []).filter((value) => (TICKET_PUSH_CATEGORIES as readonly string[]).includes(value)));
}

export async function subscribeTicketPushDevice(ticketToken: string, input: unknown, meta: { userAgent?: string | null } = {}): Promise<ActionResult<{ mutedCategories: PushCategory[] }>> {
  if (!(await getWebPushPublicKey())) return { ok: false, error: OFF };
  const parsed = subscribeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message === "This browser's push service is not supported." ? "This browser's push service is not supported." : "Invalid subscription." };
  const rsvp = await ticketRegistration(ticketToken);
  if (!rsvp) return { ok: false, error: NOT_FOUND };
  const endpointHash = pushEndpointHash(parsed.data.subscription.endpoint);
  const muted = ticketCategories(parsed.data.mutedCategories);
  const data = { endpointEncrypted: encryptWebPushSubscription(parsed.data.subscription), label: describeBrowser(meta.userAgent), failureCount: 0 };
  const saved = await prisma.$transaction(async (tx) => {
    const row = await tx.pushSubscription.upsert({
      where: { endpointHash_rsvpId: { endpointHash, rsvpId: rsvp.id } },
      create: { rsvpId: rsvp.id, platform: "web", endpointHash, mutedCategories: muted, ...data },
      update: { ...data, ...(parsed.data.mutedCategories ? { mutedCategories: muted } : {}) },
      select: { mutedCategories: true },
    });
    const extra = await tx.pushSubscription.findMany({ where: { rsvpId: rsvp.id }, orderBy: [{ updatedAt: "desc" }, { id: "asc" }], skip: MAX_TICKET_DEVICES, select: { id: true } });
    if (extra.length) await tx.pushSubscription.deleteMany({ where: { id: { in: extra.map((item) => item.id) } } });
    return row;
  });
  return { ok: true, data: { mutedCategories: normaliseMutedCategories(saved.mutedCategories) } };
}

export async function ticketPushDeviceState(ticketToken: string, input: unknown): Promise<ActionResult<{ subscribed: boolean; mutedCategories: PushCategory[] }>> {
  const parsed = endpointInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const rsvp = await ticketRegistration(ticketToken);
  if (!rsvp) return { ok: false, error: NOT_FOUND };
  const row = await prisma.pushSubscription.findUnique({ where: { endpointHash_rsvpId: { endpointHash: pushEndpointHash(parsed.data.endpoint), rsvpId: rsvp.id } }, select: { mutedCategories: true } });
  return { ok: true, data: { subscribed: Boolean(row), mutedCategories: normaliseMutedCategories(row?.mutedCategories ?? []) } };
}

export async function setTicketPushCategories(ticketToken: string, input: unknown): Promise<ActionResult<{ mutedCategories: PushCategory[] }>> {
  const parsed = ticketCategoriesSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const rsvp = await ticketRegistration(ticketToken);
  if (!rsvp) return { ok: false, error: NOT_FOUND };
  const muted = ticketCategories(parsed.data.mutedCategories);
  const updated = await prisma.pushSubscription.updateMany({ where: { endpointHash: pushEndpointHash(parsed.data.endpoint), rsvpId: rsvp.id }, data: { mutedCategories: muted } });
  if (updated.count === 0) return { ok: false, error: "Notifications are not on in this browser." };
  return { ok: true, data: { mutedCategories: muted } };
}

/** Turning notifications off works even after the event ended or the registration was declined. */
export async function removeTicketPushDevice(ticketToken: string, input: unknown): Promise<ActionResult<{ removed: number }>> {
  const parsed = endpointInputSchema.safeParse(input);
  if (!parsed.success || !TICKET_TOKEN.test(ticketToken)) return { ok: false, error: "Invalid request." };
  const rsvp = await prisma.rSVP.findUnique({ where: { checkInToken: ticketToken }, select: { id: true } });
  if (!rsvp) return { ok: false, error: NOT_FOUND };
  const removed = await prisma.pushSubscription.deleteMany({ where: { endpointHash: pushEndpointHash(parsed.data.endpoint), rsvpId: rsvp.id } });
  return { ok: true, data: { removed: removed.count } };
}

/* ---------- Organisers: "Send push" ---------- */

const PUSH_AUDIENCE_STATUSES = [RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED, RsvpStatus.PENDING_APPROVAL] as const;

const eventPushAudienceSchema = z.object({
  organisationSlug: z.string().trim().min(1).max(200),
  eventId: z.string().trim().min(1).max(64),
  statuses: z.array(z.enum(PUSH_AUDIENCE_STATUSES)).min(1, "Choose at least one registration status").max(3),
  attendance: z.nativeEnum(BroadcastAttendanceFilter).default(BroadcastAttendanceFilter.ANY),
}).strict();

const sendEventPushSchema = eventPushAudienceSchema.extend({
  message: z.string().trim().min(1, "Write a message").max(EVENT_PUSH_MESSAGE_MAX, `Keep the message under ${EVENT_PUSH_MESSAGE_MAX} characters`),
  idempotencyKey: broadcastIdempotencyKeySchema,
}).strict();

type EventPushContext = { ok: false; error: string } | { ok: true; organisationId: string; event: { id: string; title: string; slug: string }; organisationSlug: string };

/**
 * The same rule as email broadcasts (lib/core/broadcasts.ts): `guests.email`
 * (owners, admins, or a custom role with it), on an event of that
 * organisation, while any push channel is on.
 */
async function eventPushContext(userId: string, organisationSlug: string, eventId: string): Promise<EventPushContext> {
  if (!(await isPushEnabled())) return { ok: false, error: OFF };
  const organisation = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true, slug: true } });
  if (!organisation) return { ok: false, error: "Organisation not found." };
  if (!hasOrgPermission(await getMembership(userId, organisation.id), "guests.email")) return { ok: false, error: "You do not have permission to message attendees." };
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId: organisation.id }, select: { id: true, title: true, slug: true } });
  if (!event) return { ok: false, error: "Event not found." };
  return { ok: true, organisationId: organisation.id, organisationSlug: organisation.slug, event };
}

function eventPushAudience(eventId: string, statuses: readonly RsvpStatus[], attendance: BroadcastAttendanceFilter): PushAudience {
  const attended = attendance === BroadcastAttendanceFilter.CHECKED_IN
    ? Prisma.sql`AND r."checkedInAt" IS NOT NULL`
    : attendance === BroadcastAttendanceFilter.NOT_CHECKED_IN
      ? Prisma.sql`AND r."checkedInAt" IS NULL`
      : Prisma.empty;
  const matching = Prisma.sql`r."eventId" = ${eventId} AND r."status"::text IN (${Prisma.join([...statuses])}) ${attended}`;
  return {
    userIds: Prisma.sql`SELECT r."userId" FROM "RSVP" AS r WHERE ${matching} AND r."userId" IS NOT NULL`,
    rsvpIds: Prisma.sql`SELECT r."id" FROM "RSVP" AS r WHERE ${matching}`,
  };
}

/** How many devices a "Send push" to this audience reaches now (guidance; the send counts again). */
export async function countEventPushReachForUser(userId: string | null, input: unknown): Promise<ActionResult<{ devices: number }>> {
  if (!userId) return { ok: false, error: "You must be signed in." };
  const parsed = eventPushAudienceSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid audience." };
  const context = await eventPushContext(userId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!context.ok) return context;
  const devices = await countPushAudience(prisma, eventPushAudience(context.event.id, parsed.data.statuses, parsed.data.attendance), "event_messages");
  return { ok: true, data: { devices } };
}

/**
 * "Send push" (category `event_messages`): a short message from the
 * organiser to the devices of the chosen guests, titled with the event and
 * opening its page. Only when an organiser presses the button. A repeat with
 * the same idempotency key queues nothing new.
 */
export async function sendEventPushForUser(userId: string | null, input: unknown, now = new Date()): Promise<ActionResult<{ devices: number }>> {
  if (!userId) return { ok: false, error: "You must be signed in." };
  const parsed = sendEventPushSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid message." };
  const context = await eventPushContext(userId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!context.ok) return context;
  const devices = await queuePush(
    prisma,
    eventPushAudience(context.event.id, parsed.data.statuses, parsed.data.attendance),
    {
      kind: "event-message",
      organisationId: context.organisationId,
      title: context.event.title,
      body: parsed.data.message,
      url: eventPagePath(context.organisationSlug, context.event.slug),
      dedupeKey: `event-message:${context.event.id}:${parsed.data.idempotencyKey}`,
    },
    now,
  );
  if (devices > 0) startOutboxWorker();
  await recordAuditEvent({
    action: "EVENT_PUSH_QUEUED",
    actorUserId: userId,
    organisationId: context.organisationId,
    targetType: "Event",
    targetId: context.event.id,
    metadata: { deviceCount: devices, statuses: parsed.data.statuses.join(","), attendance: parsed.data.attendance },
  });
  return { ok: true, data: { devices } };
}
