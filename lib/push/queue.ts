import "server-only";

import { Prisma, type PrismaClient } from "@prisma/client";
import { enabledPushPlatforms, type PushPlatform } from "@/lib/push/appSettings";
import { clipPushText, isSitePath, PUSH_BODY_MAX, PUSH_KINDS, PUSH_TITLE_MAX, type PushKind } from "@/lib/push/kinds";
import type { PushCategory } from "@/lib/push/categories";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";

/*
 * Queueing push notifications (docs/PUSH_NOTIFICATIONS.md). One PushMessage
 * row per notification and device, written in the caller's transaction so a
 * notification exists exactly when the change it describes commits. Only
 * devices of a channel that is on (web push, the Android app through FCM, the
 * iOS app through APNs) get a row; nothing is queued while every channel is off.
 *
 * Who receives it is an audience of accounts and registrations: every
 * device of those accounts, and the ticket-page devices of those
 * registrations, minus devices that turned the kind's category off and
 * browsers subscribed before the account's last "sign out everywhere", and
 * app devices whose app session was signed out or expired. A browser that is
 * both an account's device and a ticket's gets one copy.
 */

export type PushClient = Prisma.TransactionClient | PrismaClient;

/** Ids, or a subquery that selects one text column of ids. */
type IdSource = readonly string[] | Prisma.Sql;

export type PushAudience = { userIds?: IdSource; rsvpIds?: IdSource };

export type PushNotice = {
  kind: PushKind;
  organisationId: string | null;
  title: string;
  body: string;
  /** A path on this site; never a ticket or other bearer link. */
  url: string;
  /** Another notice with the same key for the same device is not queued. */
  dedupeKey?: string | null;
};

function idCondition(column: Prisma.Sql, source: IdSource | undefined): Prisma.Sql | null {
  if (!source) return null;
  if (Array.isArray(source)) {
    const ids = [...new Set(source as readonly string[])];
    return ids.length ? Prisma.sql`${column} = ANY(${ids}::text[])` : null;
  }
  return Prisma.sql`${column} IN (${source as Prisma.Sql})`;
}

/**
 * Devices of the audience that take `category`: on a channel that is on, not
 * turned off, not signed out everywhere, not being deleted, and for app
 * devices, with an app session that is still signed in.
 */
function audienceWhere(audience: PushAudience, category: string, platforms: readonly PushPlatform[], now: Date): Prisma.Sql | null {
  const conditions = [idCondition(Prisma.sql`s."userId"`, audience.userIds), idCondition(Prisma.sql`s."rsvpId"`, audience.rsvpIds)].filter((value): value is Prisma.Sql => value !== null);
  if (conditions.length === 0 || platforms.length === 0) return null;
  return Prisma.sql`(${Prisma.join(conditions, " OR ")})
      AND s."platform" = ANY(${[...platforms]}::text[])
      AND NOT (${category} = ANY(COALESCE(s."mutedCategories", ARRAY[]::text[])))
      AND (s."userId" IS NULL OR s."sessionVersion" IS NULL OR s."sessionVersion" = u."sessionVersion")
      AND (u."id" IS NULL OR u."deleteScheduledAt" IS NULL)
      AND (s."mobileSessionId" IS NULL OR EXISTS (
        SELECT 1 FROM "MobileSession" AS ms
        WHERE ms."id" = s."mobileSessionId" AND ms."revokedAt" IS NULL AND ms."refreshExpiresAt" > ${sqlUtcTimestamp(now)}
      ))`;
}

/** How many devices (one per browser or phone) a notice of `category` would reach now. */
export async function countPushAudience(client: PushClient, audience: PushAudience, category: PushCategory, now = new Date()): Promise<number> {
  const platforms = await enabledPushPlatforms(client);
  const where = audienceWhere(audience, category, platforms, now);
  if (!where) return 0;
  const [row] = await client.$queryRaw<Array<{ devices: number }>>`
    SELECT COUNT(DISTINCT s."endpointHash")::int AS "devices"
    FROM "PushSubscription" AS s
    LEFT JOIN "User" AS u ON u."id" = s."userId"
    WHERE ${where}`;
  return row?.devices ?? 0;
}

/** Queues one notice for an audience; returns how many devices it reaches. Never throws on a repeat. */
export async function queuePush(client: PushClient, audience: PushAudience, notice: PushNotice, now = new Date()): Promise<number> {
  if (!isSitePath(notice.url)) throw new Error("Push links must be paths on this site.");
  const { category, ttlMs } = PUSH_KINDS[notice.kind];
  if (!idCondition(Prisma.sql`s."userId"`, audience.userIds) && !idCondition(Prisma.sql`s."rsvpId"`, audience.rsvpIds)) return 0;
  // Read through the caller's client: inside its transaction, not a second pool connection.
  const where = audienceWhere(audience, category, await enabledPushPlatforms(client), now);
  if (!where) return 0;

  const title = clipPushText(notice.title, PUSH_TITLE_MAX);
  const body = clipPushText(notice.body, PUSH_BODY_MAX);
  if (!title || !body) return 0;
  const expiresAt = new Date(now.getTime() + ttlMs);
  return client.$executeRaw`
    INSERT INTO "PushMessage" ("id", "subscriptionId", "organisationId", "kind", "category", "title", "body", "url", "dedupeKey", "availableAt", "expiresAt", "createdAt")
    SELECT DISTINCT ON (s."endpointHash")
      'psm' || replace(gen_random_uuid()::text, '-', ''), s."id", ${notice.organisationId}, ${notice.kind}, ${category}, ${title}, ${body}, ${notice.url}, ${notice.dedupeKey ?? null},
      ${sqlUtcTimestamp(now)}, ${sqlUtcTimestamp(expiresAt)}, ${sqlUtcTimestamp(now)}
    FROM "PushSubscription" AS s
    LEFT JOIN "User" AS u ON u."id" = s."userId"
    WHERE ${where}
    ORDER BY s."endpointHash", (s."userId" IS NULL), s."createdAt"
    ON CONFLICT ("subscriptionId", "dedupeKey") DO NOTHING`;
}
