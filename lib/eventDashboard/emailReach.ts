import "server-only";

import { cache } from "react";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { BROADCAST_UTM_MEDIUM, BROADCAST_UTM_SOURCE, broadcastCampaign } from "@/lib/broadcastLinks";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { isTracked, sumReach, unfinished, type BroadcastCountsRow, type BroadcastReach, type ReachTotals } from "@/components/event-dashboard/emails/reach";

/*
 * Reach of an event's broadcasts (docs/FEATURES.md, "Emails"): the delivery
 * counts on EventBroadcast, the messages still queued, and the page visits
 * and sign-ups whose source is a broadcast's own campaign
 * (EventTrafficSource with utm_source=yuyu, utm_medium=email). Counts only:
 * no recipient, address or message body is read. Callers pass an event id
 * they have already resolved and authorised.
 */

export type ReachInput = BroadcastCountsRow & { id: string; createdAt: Date };

/** Most broadcasts the Analytics card adds up. */
const SUMMARY_BROADCASTS = 500;

/** Reach per broadcast id for broadcasts of one event. */
export async function loadBroadcastReach(eventId: string, broadcasts: readonly ReachInput[]): Promise<Map<string, BroadcastReach>> {
  const reach = new Map<string, BroadcastReach>();
  if (broadcasts.length === 0) return reach;
  const campaigns = broadcasts.map((row) => broadcastCampaign(row.id));
  // Only a broadcast whose counts do not yet add up can still have queued messages.
  const busy = broadcasts.filter((row) => unfinished(row) > 0);
  const [traffic, queued] = await Promise.all([
    prisma.eventTrafficSource.groupBy({
      by: ["campaign"],
      where: { eventId, source: BROADCAST_UTM_SOURCE, medium: BROADCAST_UTM_MEDIUM, campaign: { in: campaigns } },
      _sum: { views: true, registrations: true },
    }),
    busy.length === 0 ? Promise.resolve([]) : loadQueuedRecipients(busy),
  ]);
  const visitsByCampaign = new Map(traffic.map((row) => [row.campaign, { visits: row._sum.views ?? 0, registrations: row._sum.registrations ?? 0 }]));
  const queuedById = new Map(queued.map((row) => [row.id, row.n]));
  broadcasts.forEach((row, index) => {
    const campaign = campaigns[index]!;
    const visits = visitsByCampaign.get(campaign) ?? { visits: 0, registrations: 0 };
    const tracked = isTracked(row);
    reach.set(row.id, {
      campaign,
      tracked,
      recipients: row.recipientCount,
      delivered: row.deliveredCount ?? 0,
      failed: row.failedCount ?? 0,
      skipped: row.skippedCount ?? 0,
      bounced: tracked ? (row.bouncedCount ?? 0) : 0,
      // Never more than the counts leave open (a stale claim being recovered is still one message).
      waiting: Math.min(queuedById.get(row.id) ?? 0, unfinished(row)),
      visits: visits.visits,
      registrations: visits.registrations,
    });
  });
  return reach;
}

/**
 * Queued broadcast messages (waiting, sending or waiting to retry) per
 * broadcast. The broadcast id sits in the JSON payload without an index of
 * its own, so the scan is narrowed by the `(status, kind, createdAt)` index
 * to unfinished broadcast rows created since the oldest broadcast asked for
 * (recipient rows are queued in the same transaction as their broadcast).
 */
async function loadQueuedRecipients(broadcasts: readonly ReachInput[]): Promise<{ id: string; n: number }[]> {
  const oldest = new Date(Math.min(...broadcasts.map((row) => row.createdAt.getTime())) - 60_000);
  return prisma.$queryRaw<{ id: string; n: number }[]>`
    SELECT "payload"->>'broadcastId' AS "id", count(*)::int AS "n"
    FROM "OutboxMessage"
    WHERE "status" IN ('PENDING', 'PROCESSING')
      AND "kind" = 'event-broadcast'
      AND "createdAt" >= ${sqlUtcTimestamp(oldest)}
      AND "payload"->>'broadcastId' IN (${Prisma.join(broadcasts.map((row) => row.id))})
    GROUP BY 1`;
}

export type EmailReachSummary = {
  totals: ReachTotals;
  /** The latest few broadcasts, newest first, for organisers who may see the Emails tab. */
  latest: (BroadcastReach & { id: string; subject: string; createdAt: Date })[];
};

/** Totals for the Analytics tab's "Emails" card, or null when the event has sent no broadcast. */
export const loadEmailReachSummary = cache(async (eventId: string): Promise<EmailReachSummary | null> => {
  const broadcasts = await prisma.eventBroadcast.findMany({
    where: { eventId },
    orderBy: { createdAt: "desc" },
    take: SUMMARY_BROADCASTS,
    select: { id: true, subject: true, createdAt: true, recipientCount: true, deliveredCount: true, failedCount: true, skippedCount: true, bouncedCount: true },
  });
  if (broadcasts.length === 0) return null;
  const reach = await loadBroadcastReach(eventId, broadcasts);
  const rows = broadcasts.map((row) => ({ ...reach.get(row.id)!, id: row.id, subject: row.subject, createdAt: row.createdAt }));
  return { totals: sumReach(rows), latest: rows.slice(0, 3) };
});
