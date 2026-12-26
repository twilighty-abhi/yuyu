import "server-only";

import { OutboxStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { markOrganisationsServed } from "@/lib/deliveryTurn";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { loadWebPushSender, type WebPushSender } from "@/lib/push/settings";
import { decryptAppPushToken, decryptWebPushSubscription } from "@/lib/push/secrets";
import { loadApnsIdentity, loadFcmIdentity, type PushPlatform } from "@/lib/push/appSettings";
import { createFcmTransport } from "@/lib/push/fcm";
import { createApnsTransport } from "@/lib/push/apns";
import type { AppPushTransport } from "@/lib/push/appTransport";
import { sendWebPush, type WebPushOutcome, type WebPushTransport } from "@/lib/push/send";
import { isPushCategory } from "@/lib/push/categories";
import { queuePush } from "@/lib/push/queue";

/*
 * The push worker (docs/PUSH_NOTIFICATIONS.md). Runs beside the email drain
 * every minute (lib/outboxWorker.ts), outside the email send rate. Each
 * message goes out on its device's channel: web push for browsers, Firebase
 * Cloud Messaging for the Android app and APNs for the iOS app. Only rows of
 * channels that are on are claimed; the others wait, and expire.
 *
 * Due rows are claimed with FOR UPDATE SKIP LOCKED under a five-minute lease,
 * taking turns between organisations like email (DeliveryTurn, queue
 * "push"), so one organisation's large send cannot hold back another's
 * "you're in". At delivery a message is dropped when its device has since
 * turned the category off, the account signed out everywhere or asked to be
 * deleted, or (an app) its app session was signed out, and failed when it expired. The push service decides the rest:
 * gone (404/410) deletes the device; 429 and 5xx retry with backoff;
 * anything else (401/403 included, a problem with our signing) fails the
 * message; five messages in a row that finally fail delete the device too,
 * unless the service blamed our credentials or settings (`channelFault`),
 * which never counts against a device. Nothing here logs an endpoint, token,
 * key or response body; `lastError` holds a status code or a short reason.
 */

export const PUSH_BATCH_SIZE = 100;
export const PUSH_DRAIN_BUDGET_MS = 30_000;
const LEASE_MS = 5 * 60_000;
const PARALLEL_SENDS = 10;
export const PUSH_MAX_ATTEMPTS = 5;
/** Wait after failed attempt n (1-based): 30 s, 2 m, 10 m, 30 m. */
export const PUSH_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000] as const;
/** Messages in a row that finally failed before a device is deleted. */
export const PUSH_SUBSCRIPTION_MAX_FAILURES = 5;

export function pushRetryDelayMs(failedAttempt: number, retryAfterMs?: number): number {
  const index = Math.min(Math.max(failedAttempt, 1), PUSH_RETRY_DELAYS_MS.length) - 1;
  return Math.max(PUSH_RETRY_DELAYS_MS[index]!, retryAfterMs ?? 0);
}

type ClaimedPush = {
  id: string;
  subscriptionId: string;
  organisationId: string | null;
  kind: string;
  category: string;
  title: string;
  body: string;
  url: string;
  attempts: number;
  expiresAt: Date;
  lockedAt: Date;
};

async function claimPushMessages(limit: number, now: Date, platforms: readonly PushPlatform[]): Promise<ClaimedPush[]> {
  const dueBy = new Date(now.getTime() + 1);
  const staleBefore = new Date(now.getTime() - LEASE_MS);
  const due = Prisma.sql`((m."status" = 'PENDING' AND m."availableAt" <= ${sqlUtcTimestamp(dueBy)}) OR (m."status" = 'PROCESSING' AND m."lockedAt" < ${sqlUtcTimestamp(staleBefore)}))`;
  // Materialised so the locking subquery runs exactly once (see lib/webhooks/delivery.ts).
  return prisma.$queryRaw<ClaimedPush[]>`
    WITH "due" AS (
      SELECT m."id", m."availableAt", t."lastServedAt",
        ROW_NUMBER() OVER (PARTITION BY m."organisationId" ORDER BY m."availableAt", m."id") AS "turn"
      FROM "PushMessage" AS m
      JOIN "PushSubscription" AS s ON s."id" = m."subscriptionId" AND s."platform" = ANY(${[...platforms]}::text[])
      LEFT JOIN "DeliveryTurn" AS t ON t."queue" = 'push' AND t."organisationId" = COALESCE(m."organisationId", '')
      WHERE ${due}
    ), "picked" AS MATERIALIZED (
      SELECT m."id" FROM "PushMessage" AS m
      JOIN "due" ON "due"."id" = m."id"
      WHERE ${due}
      ORDER BY "due"."turn", "due"."lastServedAt" ASC NULLS FIRST, "due"."availableAt", m."id"
      LIMIT ${limit}
      FOR UPDATE OF m SKIP LOCKED
    )
    UPDATE "PushMessage" AS p
    SET "status" = 'PROCESSING', "lockedAt" = ${sqlUtcTimestamp(now)}, "attempts" = p."attempts" + 1
    FROM "picked"
    WHERE p."id" = "picked"."id"
    RETURNING p."id", p."subscriptionId", p."organisationId", p."kind", p."category", p."title", p."body", p."url", p."attempts", p."expiresAt", p."lockedAt"
  `;
}

function lease(row: ClaimedPush) {
  return { id: row.id, status: OutboxStatus.PROCESSING, lockedAt: row.lockedAt };
}

type Outcome = "sent" | "failed" | "retry" | "dropped" | "gone";

async function finish(row: ClaimedPush, outcome: Outcome, options: { reason?: string; now: Date; retryAfterMs?: number; channelFault?: boolean }) {
  const { now } = options;
  if (outcome === "dropped") {
    await prisma.pushMessage.deleteMany({ where: lease(row) });
    return;
  }
  if (outcome === "gone") {
    // Deleting the device deletes its queued messages too (cascade).
    await prisma.pushSubscription.deleteMany({ where: { id: row.subscriptionId } });
    return;
  }
  if (outcome === "sent") {
    await prisma.$transaction([
      prisma.pushMessage.updateMany({ where: lease(row), data: { status: OutboxStatus.SENT, sentAt: now, lockedAt: null, lastError: null } }),
      prisma.pushSubscription.updateMany({ where: { id: row.subscriptionId }, data: { lastSuccessAt: now, failureCount: 0 } }),
    ]);
    return;
  }
  const nextAt = new Date(now.getTime() + pushRetryDelayMs(row.attempts, options.retryAfterMs));
  if (outcome === "retry" && row.attempts < PUSH_MAX_ATTEMPTS && nextAt < row.expiresAt) {
    await prisma.pushMessage.updateMany({ where: lease(row), data: { status: OutboxStatus.PENDING, availableAt: nextAt, lockedAt: null, lastError: options.reason ?? "Retrying" } });
    return;
  }
  await prisma.pushMessage.updateMany({ where: lease(row), data: { status: OutboxStatus.FAILED, lockedAt: null, lastError: options.reason ?? "Failed" } });
  // Not the device's fault: an expired notice, or a refusal of our credentials or settings.
  if (options.reason === "Expired" || options.channelFault) return;
  const device = await prisma.pushSubscription.update({ where: { id: row.subscriptionId }, data: { failureCount: { increment: 1 } }, select: { failureCount: true } }).catch(() => null);
  if (device && device.failureCount >= PUSH_SUBSCRIPTION_MAX_FAILURES) {
    await prisma.pushSubscription.deleteMany({ where: { id: row.subscriptionId, failureCount: { gte: PUSH_SUBSCRIPTION_MAX_FAILURES } } });
  }
}

async function mapLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await run(item);
    }
  }));
}

export type PushPassOptions = {
  now?: () => Date;
  budgetMs?: number;
  batchSize?: number;
  transport?: WebPushTransport;
  sender?: WebPushSender | null;
  /** The Android (FCM) and iOS (APNs) channels; undefined loads them from the instance settings, null means off. */
  android?: AppPushTransport | null;
  ios?: AppPushTransport | null;
};

type AppChannels = { android: AppPushTransport | null; ios: AppPushTransport | null };

/** The app channels for one pass: given (tests) or built from the instance settings. Built ones are closed by the caller. */
async function openAppChannels(options: PushPassOptions): Promise<AppChannels & { owned: AppPushTransport[] }> {
  const owned: AppPushTransport[] = [];
  let android = options.android ?? null;
  let ios = options.ios ?? null;
  if (options.android === undefined) {
    const identity = await loadFcmIdentity().catch(() => null);
    if (identity) owned.push((android = createFcmTransport(identity)));
  }
  if (options.ios === undefined) {
    const identity = await loadApnsIdentity().catch(() => null);
    if (identity) owned.push((ios = createApnsTransport(identity)));
  }
  return { android, ios, owned };
}

export type PushPassResult = { sent: number; failed: number; retried: number; dropped: number; removedDevices: number; digests: number };

/** Delivers due push notifications until nothing is due or the time budget is spent. Never throws for one bad message. */
export async function deliverPushMessages(options: PushPassOptions = {}): Promise<PushPassResult> {
  const sender = options.sender === undefined ? await loadWebPushSender() : options.sender;
  const channels = await openAppChannels(options);
  try {
    return await deliverWith(options, sender, channels);
  } finally {
    for (const transport of channels.owned) await Promise.resolve(transport.close()).catch(() => undefined);
  }
}

async function deliverWith(options: PushPassOptions, sender: WebPushSender | null, apps: AppChannels): Promise<PushPassResult> {
  const result: PushPassResult = { sent: 0, failed: 0, retried: 0, dropped: 0, removedDevices: 0, digests: 0 };
  const clock = options.now ?? (() => new Date());
  const platforms: PushPlatform[] = [...(sender ? ["web" as const] : []), ...(apps.android ? ["android" as const] : []), ...(apps.ios ? ["ios" as const] : [])];
  // Every channel off, or no readable key: nothing is sent and nothing is
  // claimed. Queued rows expire and are purged (lib/retention.ts).
  if (platforms.length === 0) return result;
  const transport = options.transport ?? sendWebPush;
  const batchSize = options.batchSize ?? PUSH_BATCH_SIZE;
  const deadline = clock().getTime() + (options.budgetMs ?? PUSH_DRAIN_BUDGET_MS);

  for (;;) {
    const now = clock();
    const rows = await claimPushMessages(batchSize, now, platforms);
    if (rows.length === 0) break;
    const devices = await prisma.pushSubscription.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.subscriptionId))] } },
      select: {
        id: true, platform: true, endpointEncrypted: true, mutedCategories: true, userId: true, sessionVersion: true, mobileSessionId: true,
        user: { select: { sessionVersion: true, deleteScheduledAt: true } },
        mobileSession: { select: { revokedAt: true, refreshExpiresAt: true } },
      },
    });
    const byId = new Map(devices.map((device) => [device.id, device]));
    let retriedThisBatch = 0;
    await mapLimited(rows, PARALLEL_SENDS, async (row) => {
      const at = clock();
      const device = byId.get(row.subscriptionId);
      if (!device) return;
      if (row.expiresAt <= at) {
        result.failed++;
        return finish(row, "failed", { reason: "Expired", now: at });
      }
      const stale = device.userId !== null && (device.user?.deleteScheduledAt || (device.sessionVersion !== null && device.sessionVersion !== device.user?.sessionVersion));
      // An app device whose app session signed out or expired gets nothing more.
      const signedOut = device.mobileSessionId !== null && (!device.mobileSession || device.mobileSession.revokedAt !== null || device.mobileSession.refreshExpiresAt <= at);
      if (!isPushCategory(row.category) || device.mutedCategories.includes(row.category) || stale || signedOut) {
        result.dropped++;
        return finish(row, "dropped", { now: at });
      }
      const ttlSeconds = Math.max(60, Math.floor((row.expiresAt.getTime() - at.getTime()) / 1000));
      const urgency = row.category === "essential" ? "high" : "normal";
      let outcome: WebPushOutcome;
      if (device.platform === "web") {
        // Claimed only while web push is on.
        if (!sender) return;
        const subscription = decryptWebPushSubscription(device.endpointEncrypted);
        if (!subscription) {
          result.removedDevices++;
          return finish(row, "gone", { now: at });
        }
        try {
          outcome = await transport({ subscription, payload: { title: row.title, body: row.body, url: row.url, tag: row.id }, ttlSeconds, urgency, sender });
        } catch {
          outcome = { result: "retry", reason: "Send failed" };
        }
      } else if (device.platform === "android" || device.platform === "ios") {
        const channel = apps[device.platform];
        // Claimed only while its channel is on; a channel turned off mid-pass leaves the row to its lease.
        if (!channel) return;
        const token = decryptAppPushToken(device.endpointEncrypted, device.platform);
        if (!token) {
          result.removedDevices++;
          return finish(row, "gone", { now: at });
        }
        try {
          outcome = await channel.send({ token, title: row.title, body: row.body, url: row.url, kind: row.kind, tag: row.id, ttlSeconds, expiresAt: row.expiresAt, urgency });
        } catch {
          outcome = { result: "retry", reason: "Send failed" };
        }
      } else {
        result.failed++;
        return finish(row, "failed", { reason: "Unknown platform", now: at });
      }
      const done = clock();
      if (outcome.result === "sent") {
        result.sent++;
        return finish(row, "sent", { now: done });
      }
      if (outcome.result === "gone") {
        result.removedDevices++;
        return finish(row, "gone", { now: done });
      }
      if (outcome.result === "retry") {
        retriedThisBatch++;
        const willRetry = row.attempts < PUSH_MAX_ATTEMPTS;
        if (willRetry) result.retried++;
        else result.failed++;
        return finish(row, "retry", { reason: outcome.reason, retryAfterMs: outcome.retryAfterMs, channelFault: outcome.channelFault, now: done });
      }
      result.failed++;
      return finish(row, "failed", { reason: outcome.reason, channelFault: outcome.channelFault, now: done });
    }).catch(() => undefined);
    await markOrganisationsServed("push", rows.map((row) => row.organisationId));
    // Every message of a full batch had to be retried: the push services are
    // likely unreachable, so wait for the next pass.
    if (retriedThisBatch === rows.length) break;
    if (rows.length < batchSize) break;
    if (clock().getTime() >= deadline) break;
  }
  return result;
}

const DIGEST_KEY = "push-approval-digest";
const DIGEST_EVERY_MS = 60 * 60_000;
const DIGEST_EVENT_LIMIT = 500;
/** Organisation permissions that can approve sign-ups on every event (lib/permissionCatalogue.ts). */
const APPROVER_PERMISSIONS = ["guests.manage", "events.manage"];

/**
 * For organisers: new sign-ups awaiting approval, at most once an hour
 * (roadmap 5.4). One run per hour across all replicas claims the
 * OperationalHeartbeat row; it counts registrations that arrived since the
 * previous run and are still waiting, per live event, and tells the people
 * who can approve them: owners and admins, members whose custom role holds
 * `guests.manage` or `events.manage`, and co-organisers of the event with
 * Manage registrations. Counts and the event title only, never names.
 */
export async function queueApprovalDigests(now = new Date()): Promise<number> {
  await prisma.$executeRaw`INSERT INTO "OperationalHeartbeat" ("key", "updatedAt") VALUES (${DIGEST_KEY}, ${sqlUtcTimestamp(now)}) ON CONFLICT ("key") DO NOTHING`;
  const claimed = await prisma.$queryRaw<Array<{ previous: Date | null }>>`
    WITH "prev" AS (SELECT "key", "lastStartedAt" FROM "OperationalHeartbeat" WHERE "key" = ${DIGEST_KEY} FOR UPDATE)
    UPDATE "OperationalHeartbeat" AS h
    SET "lastStartedAt" = ${sqlUtcTimestamp(now)}, "updatedAt" = ${sqlUtcTimestamp(now)}
    FROM "prev"
    WHERE h."key" = "prev"."key" AND ("prev"."lastStartedAt" IS NULL OR "prev"."lastStartedAt" <= ${sqlUtcTimestamp(new Date(now.getTime() - DIGEST_EVERY_MS))})
    RETURNING "prev"."lastStartedAt" AS "previous"`;
  if (claimed.length === 0) return 0;
  // The first run looks back one hour; later runs start where the last one did.
  const since = claimed[0]!.previous ?? new Date(now.getTime() - DIGEST_EVERY_MS);
  const events = await prisma.$queryRaw<Array<{ eventId: string; organisationId: string; organisationSlug: string; title: string; count: number }>>`
    SELECT e."id" AS "eventId", e."organisationId", o."slug" AS "organisationSlug", e."title", COUNT(r."id")::int AS "count"
    FROM "Event" AS e
    JOIN "Organisation" AS o ON o."id" = e."organisationId"
    JOIN "RSVP" AS r ON r."eventId" = e."id" AND r."status" = 'PENDING_APPROVAL'
      AND r."createdAt" > ${sqlUtcTimestamp(since)} AND r."createdAt" <= ${sqlUtcTimestamp(now)}
    WHERE e."status" = 'PUBLISHED' AND e."endDateTime" > ${sqlUtcTimestamp(now)}
    GROUP BY e."id", e."organisationId", o."slug", e."title"
    ORDER BY COUNT(r."id") DESC, e."id"
    LIMIT ${DIGEST_EVENT_LIMIT}`;
  const hour = Math.floor(now.getTime() / DIGEST_EVERY_MS);
  let queued = 0;
  for (const event of events) {
    const approvers = Prisma.sql`
      SELECT m."userId" FROM "Membership" AS m
      LEFT JOIN "OrganisationRole" AS role ON role."id" = m."customRoleId"
      WHERE m."organisationId" = ${event.organisationId}
        AND (m."role" IN ('OWNER', 'ADMIN')
          OR (m."role" = 'MEMBER' AND role."archivedAt" IS NULL AND role."organisationId" = m."organisationId" AND role."permissions" && ${APPROVER_PERMISSIONS}::text[]))
      UNION
      SELECT c."userId" FROM "EventCollaborator" AS c
      WHERE c."eventId" = ${event.eventId} AND 'MANAGE_REGISTRATIONS' = ANY(c."permissions"::text[])`;
    queued += await queuePush(
      prisma,
      { userIds: approvers },
      {
        kind: "approval-digest",
        organisationId: event.organisationId,
        title: `Sign-ups to approve: ${event.title}`,
        body: `${event.count} new ${event.count === 1 ? "sign-up is" : "sign-ups are"} waiting for your approval.`,
        url: `/dashboard/${encodeURIComponent(event.organisationSlug)}/event/${encodeURIComponent(event.eventId)}?tab=guests`,
        dedupeKey: `approval-digest:${event.eventId}:${hour}`,
      },
      now,
    ).catch(() => 0);
  }
  await prisma.operationalHeartbeat.update({ where: { key: DIGEST_KEY }, data: { lastSucceededAt: now, lastSent: queued } }).catch(() => undefined);
  return queued;
}

/** One push pass: the hourly approval digest, then delivery on every channel that is on. */
export async function runPushDelivery(options: PushPassOptions = {}): Promise<PushPassResult> {
  const now = (options.now ?? (() => new Date()))();
  const sender = options.sender === undefined ? await loadWebPushSender() : options.sender;
  const channels = await openAppChannels(options);
  try {
    if (!sender && !channels.android && !channels.ios) return { sent: 0, failed: 0, retried: 0, dropped: 0, removedDevices: 0, digests: 0 };
    const digests = await queueApprovalDigests(now).catch(() => 0);
    const delivered = await deliverWith(options, sender, channels);
    return { ...delivered, digests };
  } finally {
    for (const transport of channels.owned) await Promise.resolve(transport.close()).catch(() => undefined);
  }
}

const PUSH_LOG_DAYS = 7;
/** Ticket-page devices stay this long after their event ends. */
const TICKET_DEVICE_DAYS_AFTER_EVENT = 7;

/**
 * An account's browser that went off with a session change (password, MFA,
 * email, "sign out everywhere") stays this long, so signing in there again
 * and opening Account -> Notifications can turn it back on.
 */
const STALE_DEVICE_DAYS = 30;

/** Hourly clean-up (lib/retention.ts): old sent and failed rows, rows that expired unsent, ticket devices of past events, long-stale account devices and app devices of signed-out app sessions. */
export async function purgePushData(now = new Date()) {
  const logBefore = new Date(now.getTime() - PUSH_LOG_DAYS * 24 * 60 * 60_000);
  const ticketBefore = new Date(now.getTime() - TICKET_DEVICE_DAYS_AFTER_EVENT * 24 * 60 * 60_000);
  const staleBefore = new Date(now.getTime() - STALE_DEVICE_DAYS * 24 * 60 * 60_000);
  const [finished, expired, ticketDevices, staleDevices, appDevices] = await prisma.$transaction([
    prisma.pushMessage.deleteMany({ where: { status: { in: [OutboxStatus.SENT, OutboxStatus.FAILED] }, createdAt: { lt: logBefore } } }),
    prisma.pushMessage.deleteMany({ where: { status: OutboxStatus.PENDING, expiresAt: { lt: now } } }),
    prisma.pushSubscription.deleteMany({
      where: { rsvpId: { not: null }, rsvp: { OR: [{ event: { endDateTime: { lt: ticketBefore } } }, { eventInstance: { endDateTime: { lt: ticketBefore } } }] } },
    }),
    prisma.$executeRaw`
      DELETE FROM "PushSubscription" AS s
      USING "User" AS u
      WHERE u."id" = s."userId"
        AND s."sessionVersion" IS NOT NULL
        AND s."sessionVersion" <> u."sessionVersion"
        AND s."updatedAt" < ${sqlUtcTimestamp(staleBefore)}`,
    // An app device whose app session was signed out (or revoked for refresh
    // token reuse) or can no longer be refreshed. Signing out deletes it at
    // once (lib/mobileAuth.ts); this catches the rest. The app registers
    // again after the next sign-in.
    prisma.pushSubscription.deleteMany({
      where: { mobileSessionId: { not: null }, mobileSession: { OR: [{ revokedAt: { not: null } }, { refreshExpiresAt: { lt: now } }] } },
    }),
  ]);
  return { pushMessages: finished.count + expired.count, ticketPushDevices: ticketDevices.count, stalePushDevices: staleDevices + appDevices.count };
}
