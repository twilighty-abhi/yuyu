/*
 * Reach of a sent broadcast (docs/FEATURES.md, "Emails"): delivery counts
 * kept by the outbox worker and the page visits its tagged links brought.
 * Pure and Prisma-free so the wording can be unit-tested; the loader is
 * lib/eventDashboard/emailReach.ts.
 */

export type BroadcastReach = {
  /** The broadcast's utm_campaign (lib/broadcastLinks.ts). */
  campaign: string;
  /** False for broadcasts sent before delivery was counted: no counts and no tagged links. */
  tracked: boolean;
  recipients: number;
  delivered: number;
  failed: number;
  skipped: number;
  /** Refused by the recipient's mail server as a hard bounce (docs/EMAIL_BOUNCES.md). */
  bounced: number;
  /** Messages still in the queue (waiting, sending, or waiting to retry). */
  waiting: number;
  /** Entry views of the event's pages that came from this broadcast's links. */
  visits: number;
  /** Registrations made in those visits. */
  registrations: number;
};

export type BroadcastCountsRow = {
  recipientCount: number;
  deliveredCount: number | null;
  failedCount: number | null;
  skippedCount: number | null;
  /** Hard bounces; counted only while the three counts above are tracked. Absent on rows that did not load it. */
  bouncedCount?: number;
};

/** Whether a broadcast row has delivery counts (all three are set together, or none). */
export function isTracked(row: BroadcastCountsRow): row is BroadcastCountsRow & { deliveredCount: number; failedCount: number; skippedCount: number } {
  return row.deliveredCount !== null && row.failedCount !== null && row.skippedCount !== null;
}

/** Recipients not yet finished either way: still queued, or (during a release overlap) sent by an older worker. */
export function unfinished(row: BroadcastCountsRow): number {
  if (!isTracked(row)) return 0;
  return Math.max(0, row.recipientCount - row.deliveredCount - row.failedCount - row.skippedCount - (row.bouncedCount ?? 0));
}

function plural(count: number, one: string, many: string) {
  return `${count.toLocaleString("en-GB")} ${count === 1 ? one : many}`;
}

/**
 * "405 delivered · 2 bounced · 4 failed · 3 skipped · 5 sending". Delivered
 * is always shown; the others only when there are any.
 */
export function deliveryLine(reach: Pick<BroadcastReach, "delivered" | "failed" | "skipped" | "waiting"> & { bounced?: number }): string {
  const parts = [`${reach.delivered.toLocaleString("en-GB")} delivered`];
  if ((reach.bounced ?? 0) > 0) parts.push(`${reach.bounced!.toLocaleString("en-GB")} bounced`);
  if (reach.failed > 0) parts.push(`${reach.failed.toLocaleString("en-GB")} failed`);
  if (reach.skipped > 0) parts.push(`${reach.skipped.toLocaleString("en-GB")} skipped`);
  if (reach.waiting > 0) parts.push(`${reach.waiting.toLocaleString("en-GB")} sending`);
  return parts.join(" · ");
}

/** "37 visits and 9 sign-ups from this email's links", or a quieter line when there are none yet. */
export function visitsLine(reach: Pick<BroadcastReach, "visits" | "registrations">): string {
  if (reach.visits === 0 && reach.registrations === 0) return "No visits from this email's links yet";
  return `${plural(reach.visits, "visit", "visits")} and ${plural(reach.registrations, "sign-up", "sign-ups")} from this email's links`;
}

export type ReachTotals = {
  emails: number;
  /** Emails with delivery counts; the rest were sent before counting began. */
  tracked: number;
  recipients: number;
  /** Recipients of tracked emails only, so "delivered of" compares like with like. */
  trackedRecipients: number;
  delivered: number;
  failed: number;
  skipped: number;
  bounced: number;
  visits: number;
  registrations: number;
};

/** Adds up broadcasts for the Analytics card. */
export function sumReach(rows: readonly BroadcastReach[]): ReachTotals {
  const totals: ReachTotals = { emails: 0, tracked: 0, recipients: 0, trackedRecipients: 0, delivered: 0, failed: 0, skipped: 0, bounced: 0, visits: 0, registrations: 0 };
  for (const row of rows) {
    totals.emails += 1;
    totals.recipients += row.recipients;
    totals.visits += row.visits;
    totals.registrations += row.registrations;
    if (!row.tracked) continue;
    totals.tracked += 1;
    totals.trackedRecipients += row.recipients;
    totals.delivered += row.delivered;
    totals.failed += row.failed;
    totals.skipped += row.skipped;
    totals.bounced += row.bounced;
  }
  return totals;
}
