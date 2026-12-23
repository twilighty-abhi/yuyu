/*
 * Pure helpers for the "Sign-ups, cancellations and the waitlist" section of
 * the event Analytics tab (StatusHistorySection.tsx). The loader
 * (lib/eventDashboard/statusHistory.ts) returns counts per day, per reason
 * and per timing bucket; these fold them for display. No Prisma, no I/O.
 */

import { cachedDateTimeFormat } from "@/lib/format/intlCache";

/** One local calendar day (YYYY-MM-DD in the event's timezone). */
export type HistoryDay = { day: string; signUps: number; removed: number };

export const CANCEL_BUCKETS = [
  { key: "15-plus", label: "15 or more days before" },
  { key: "8-14", label: "8–14 days before" },
  { key: "3-7", label: "3–7 days before" },
  { key: "1-2", label: "1–2 days before" },
  { key: "last-day", label: "Less than a day before" },
  { key: "after-start", label: "After it started" },
] as const;

export type CancelBucket = (typeof CANCEL_BUCKETS)[number]["key"];

export type CancellationRow = { reason: string; bucket: string; count: number };

export const CANCEL_GROUPS = [
  { key: "guest", short: "By guest", label: "Cancelled by the guest", hint: "From their ticket, account, the app or a booking link", tone: "bg-danger-solid" },
  { key: "attendance", short: "Not coming", label: "Said they're not coming", hint: "Place released after “Are you still coming?”", tone: "bg-warning-solid" },
  { key: "organiser", short: "Organiser", label: "Removed by an organiser", hint: "From Guests, or a deleted team", tone: "bg-primary" },
  { key: "other", short: "Other", label: "Other", hint: "Team changes and anything else", tone: "bg-line-strong" },
] as const;

export type CancelGroup = (typeof CANCEL_GROUPS)[number]["key"];

/** Which group a history reason belongs to (lib/rsvpStatusHistory.ts). */
export function cancelGroup(reason: string): CancelGroup {
  if (reason === "guest-cancel" || reason === "pass-cancel") return "guest";
  if (reason === "attendance-decline") return "attendance";
  if (reason === "organiser-remove") return "organiser";
  return "other";
}

export type CancellationSummary = {
  total: number;
  byGroup: Record<CancelGroup, number>;
  /** Only buckets with at least one cancellation, earliest (furthest before the start) first. */
  buckets: Array<{ key: CancelBucket; label: string; total: number; byGroup: Record<CancelGroup, number> }>;
  /** Groups with at least one cancellation, in display order. */
  groups: CancelGroup[];
};

function emptyGroups(): Record<CancelGroup, number> {
  return { guest: 0, attendance: 0, organiser: 0, other: 0 };
}

export function foldCancellations(rows: readonly CancellationRow[]): CancellationSummary {
  const byGroup = emptyGroups();
  const perBucket = new Map<string, Record<CancelGroup, number>>();
  let total = 0;
  for (const row of rows) {
    if (row.count <= 0) continue;
    const group = cancelGroup(row.reason);
    byGroup[group] += row.count;
    total += row.count;
    const bucket = perBucket.get(row.bucket) ?? emptyGroups();
    bucket[group] += row.count;
    perBucket.set(row.bucket, bucket);
  }
  const buckets = CANCEL_BUCKETS.flatMap((bucket) => {
    const counts = perBucket.get(bucket.key);
    if (!counts) return [];
    return [{ key: bucket.key, label: bucket.label, total: Object.values(counts).reduce((sum, value) => sum + value, 0), byGroup: counts }];
  });
  const groups = CANCEL_GROUPS.map((group) => group.key).filter((key) => byGroup[key] > 0);
  return { total, byGroup, buckets, groups };
}

const DAY_MS = 86_400_000;

/** A date's calendar day in `timeZone`, as YYYY-MM-DD (the loader's day keys). */
export function localDayKey(date: Date, timeZone: string): string {
  return cachedDateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

function dayIndex(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return Date.UTC(year!, month! - 1, date!) / DAY_MS;
}

function dayLabel(index: number): string {
  const date = new Date(index * DAY_MS);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type HistoryColumn = { label: string; signUps: number; removed: number };

export type HistoryTimeline = {
  columns: HistoryColumn[];
  intervalDays: number;
  signUps: number;
  removed: number;
  /** The largest single bar, for scaling both directions alike. */
  largest: number;
};

/**
 * Sign-ups and cancellations per day from the first recorded change to
 * `untilDay` (today, or the event's last day once it has ended), grouped so
 * there are at most `maxColumns` columns; the last column ends on
 * `untilDay`. Days after `untilDay` are left out. Null with nothing to show.
 */
export function historyTimeline(days: readonly HistoryDay[], untilDay: string, maxColumns = 14): HistoryTimeline | null {
  const last = dayIndex(untilDay);
  const shown = days.filter((day) => dayIndex(day.day) <= last && (day.signUps > 0 || day.removed > 0));
  if (shown.length === 0) return null;
  const first = Math.min(...shown.map((day) => dayIndex(day.day)));
  const spanDays = last - first + 1;
  const intervalDays = Math.max(1, Math.ceil(spanDays / maxColumns));
  const count = Math.ceil(spanDays / intervalDays);
  const start = last - count * intervalDays + 1;
  const columns = Array.from({ length: count }, (_, index) => {
    const from = start + index * intervalDays;
    const to = from + intervalDays - 1;
    return { label: intervalDays === 1 ? dayLabel(from) : `${dayLabel(from)} – ${dayLabel(to)}`, signUps: 0, removed: 0 };
  });
  for (const day of shown) {
    const column = columns[Math.floor((dayIndex(day.day) - start) / intervalDays)]!;
    column.signUps += day.signUps;
    column.removed += day.removed;
  }
  const signUps = columns.reduce((sum, column) => sum + column.signUps, 0);
  const removed = columns.reduce((sum, column) => sum + column.removed, 0);
  const largest = Math.max(1, ...columns.map((column) => Math.max(column.signUps, column.removed)));
  return { columns, intervalDays, signUps, removed, largest };
}

/** "12 minutes", "5 hours", "2.5 days". Null stays null (shown as a dash). */
export function formatWait(seconds: number | null): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return null;
  const minutes = seconds / 60;
  if (minutes < 1) return "under a minute";
  if (minutes < 60) {
    const rounded = Math.round(minutes);
    return `${rounded} ${rounded === 1 ? "minute" : "minutes"}`;
  }
  const hours = minutes / 60;
  if (hours < 48) {
    const rounded = hours < 10 ? Math.round(hours * 10) / 10 : Math.round(hours);
    return `${rounded} ${rounded === 1 ? "hour" : "hours"}`;
  }
  const daysValue = hours / 24;
  const rounded = daysValue < 10 ? Math.round(daysValue * 10) / 10 : Math.round(daysValue);
  return `${rounded} days`;
}

/** Share as a whole percent, or null when there is nothing to divide by. */
export function share(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 100);
}

export type StatusHistorySummary = {
  /** The first recorded change for this event. */
  trackedSince: Date;
  days: HistoryDay[];
  cancellations: CancellationRow[];
  /** Registrations now (any status; crew and walk-ins left out). */
  current: number;
  /** Of those, made before changes were recorded (so not in the sign-up counts). */
  untracked: number;
  waitlist: {
    joined: number;
    promoted: number;
    autoPromoted: number;
    /** Cancelled, removed or declined while waiting. */
    left: number;
    medianWaitSeconds: number | null;
    waitingNow: number;
  };
  approvals: {
    requests: number;
    approved: number;
    declined: number;
    /** Cancelled or removed while waiting for a decision. */
    withdrawn: number;
    medianDecisionSeconds: number | null;
    pendingNow: number;
    medianPendingSeconds: number | null;
    oldestPendingSeconds: number | null;
  };
  /** After the event has ended: confirmed guests who were not checked in, by how they got their place. */
  noShows: {
    confirmed: number;
    noShows: number;
    fromWaitlist: { confirmed: number; noShows: number };
    approved: { confirmed: number; noShows: number };
  } | null;
};
