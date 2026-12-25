import type { ApiFeedCursor } from "@/lib/api/v1/pagination";

/*
 * Position rules for the check-in change feed (checkins:read,
 * lib/api/v1/checkIns.ts). Kept free of database imports so they are
 * unit-tested on their own.
 *
 * Changes are ordered by when they were recorded and handed out only once
 * they are older than a settling time. A check-in row's recorded time is the
 * start of the transaction that wrote it, and a transaction can commit a few
 * seconds after it starts, so a newer row can become visible before an older
 * one. Holding every change back until it is FEED_SETTLE_SECONDS old means
 * that, by the time a position is handed out, every transaction that could
 * still write before it has finished: a client that follows the cursor never
 * misses a change. Writing transactions are capped well below this (the
 * longest, capacity transactions, at 15 seconds: lib/transactionBusy.ts).
 */

/** How long a change waits before the feed hands it out. */
export const FEED_SETTLE_SECONDS = 60;

/** "Everything before this instant": the position at the start of a time, before every change recorded then. */
export function feedPositionBefore(at: Date): ApiFeedCursor {
  return { at, id: "" };
}

/** Orders two positions: by time, then by id in byte order (the SQL compares with COLLATE "C"). */
export function compareFeedPositions(a: ApiFeedCursor, b: ApiFeedCursor) {
  const time = a.at.getTime() - b.at.getTime();
  if (time !== 0) return time;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The cursor to return. With more changes ready, the last change handed out.
 * Otherwise every change before the horizon has been handed out, so the
 * cursor moves up to the horizon (never backwards from where the client
 * was), which keeps later calls cheap and lets an empty page carry the
 * client forward.
 */
export function nextFeedPosition(params: {
  from: ApiFeedCursor | null;
  lastRow: ApiFeedCursor | null;
  hasMore: boolean;
  horizon: Date;
}): ApiFeedCursor {
  if (params.hasMore && params.lastRow) return params.lastRow;
  const candidates = [feedPositionBefore(params.horizon), params.lastRow, params.from].filter((value): value is ApiFeedCursor => value !== null);
  return candidates.reduce((best, candidate) => (compareFeedPositions(candidate, best) > 0 ? candidate : best));
}
