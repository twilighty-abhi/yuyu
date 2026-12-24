import { cachedDateTimeFormat } from "@/lib/format/intlCache";
import { safeTimeZone } from "@/lib/timeZone";
import { percentOf, rowFill, rowTurnout, type OrgEventRow } from "@/lib/orgAnalyticsMetrics";

/*
 * Pure groupers over the rows organisation analytics already loaded (at most
 * a few thousand), for the Events and Timing tabs: top events, per-tag,
 * format and privacy comparisons, approval outcomes, waitlist demand and
 * start-weekday performance. Counts of events and registrations only: the
 * events table already shows each event's numbers to the same owners and
 * admins, so these are not people counts and need no small-group hiding.
 */

/** Turnout tops need at least this many people going, so a tiny event does not lead the list. */
export const TOP_TURNOUT_MIN_GOING = 10;
export const TOP_COUNT = 5;

export type TopEntry = { id: string; kind: OrgEventRow["kind"]; title: string; start: Date; timeZone: string; value: number };
export type TopEvents = { turnout: TopEntry[]; fill: TopEntry[]; going: TopEntry[]; feedback: TopEntry[] };

export function topEvents(rows: OrgEventRow[], now: Date): TopEvents {
  const top = (value: (row: OrgEventRow) => number | null) =>
    rows
      .flatMap((row) => {
        const v = value(row);
        return v == null ? [] : [{ id: row.id, kind: row.kind, title: row.title, start: row.start, timeZone: row.timeZone, value: v }];
      })
      .sort((a, b) => b.value - a.value || b.start.getTime() - a.start.getTime() || a.id.localeCompare(b.id))
      .slice(0, TOP_COUNT);
  return {
    turnout: top((row) => (row.end <= now && row.going >= TOP_TURNOUT_MIN_GOING ? rowTurnout(row, now) : null)),
    fill: top((row) => rowFill(row)),
    going: top((row) => (row.going > 0 ? row.going : null)),
    feedback: top((row) => (row.feedback ? row.feedback : null)),
  };
}

export type GroupSummary = {
  key: string;
  label: string;
  events: number;
  going: number;
  checkedIn: number;
  /** At finished events. */
  turnout: number | null;
  /** Average fill of events with a capacity. */
  fill: number | null;
  /** Feedback responses per person checked in, at events with a form. */
  feedbackRate: number | null;
};

function summarise(key: string, label: string, rows: OrgEventRow[], now: Date): GroupSummary {
  const finished = rows.filter((row) => row.end <= now);
  const finishedGoing = finished.reduce((sum, row) => sum + row.going, 0);
  const finishedCheckedIn = finished.reduce((sum, row) => sum + row.checkedIn, 0);
  const fills = rows.map((row) => rowFill(row)).filter((value): value is number => value != null);
  const withForm = rows.filter((row) => row.feedback != null);
  const feedback = withForm.reduce((sum, row) => sum + (row.feedback ?? 0), 0);
  const feedbackBase = withForm.reduce((sum, row) => sum + row.checkedIn, 0);
  const turnout = percentOf(finishedCheckedIn, finishedGoing);
  const feedbackRate = percentOf(feedback, feedbackBase);
  return {
    key,
    label,
    events: rows.length,
    going: rows.reduce((sum, row) => sum + row.going, 0),
    checkedIn: rows.reduce((sum, row) => sum + row.checkedIn, 0),
    turnout: turnout == null ? null : Math.min(100, turnout),
    fill: fills.length ? Math.round(fills.reduce((sum, value) => sum + value, 0) / fills.length) : null,
    feedbackRate: feedbackRate == null ? null : Math.min(100, feedbackRate),
  };
}

export const TOP_TAGS = 20;

/**
 * Per-tag comparison: an event with three tags counts in all three groups.
 * The tags with the most events come first (at most TOP_TAGS), then "No tag"
 * for events without one. Series dates have no tags and are left out.
 */
export function perTag(rows: OrgEventRow[], now: Date): GroupSummary[] {
  const events = rows.filter((row) => row.kind === "event");
  const byTag = new Map<string, OrgEventRow[]>();
  const untagged: OrgEventRow[] = [];
  for (const row of events) {
    if (row.tags.length === 0) untagged.push(row);
    for (const tag of new Set(row.tags)) byTag.set(tag, [...(byTag.get(tag) ?? []), row]);
  }
  const groups = [...byTag.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, TOP_TAGS)
    .map(([tag, tagRows]) => summarise(`tag:${tag}`, tag, tagRows, now));
  if (untagged.length) groups.push(summarise("untagged", "No tag", untagged, now));
  return groups;
}

/** Online vs in person (series dates are counted as in person: a series has no format). */
export function byFormat(rows: OrgEventRow[], now: Date): GroupSummary[] {
  const online = rows.filter((row) => row.kind === "event" && row.isOnline);
  const inPerson = rows.filter((row) => !(row.kind === "event" && row.isOnline));
  return [summarise("online", "Online", online, now), summarise("inperson", "In person", inPerson, now)].filter((group) => group.events > 0);
}

const PRIVACY_ORDER: Array<[string, string]> = [
  ["PUBLIC", "Public"],
  ["HIDDEN_LINK", "Link only"],
  ["APPROVAL_REQUIRED", "Approval needed"],
  ["INVITE_ONLY", "Invite only"],
];

export function byPrivacy(rows: OrgEventRow[], now: Date): GroupSummary[] {
  return PRIVACY_ORDER.map(([value, label]) => summarise(value, label, rows.filter((row) => row.privacy === value), now)).filter((group) => group.events > 0);
}

export type StatusMix = { confirmed: number; waitlisted: number; pending: number; rejected: number; total: number };

export function statusMix(rows: OrgEventRow[]): StatusMix {
  const confirmed = rows.reduce((sum, row) => sum + row.going, 0);
  const waitlisted = rows.reduce((sum, row) => sum + row.waitlisted, 0);
  const pending = rows.reduce((sum, row) => sum + row.pending, 0);
  const rejected = rows.reduce((sum, row) => sum + row.rejected, 0);
  return { confirmed, waitlisted, pending, rejected, total: confirmed + waitlisted + pending + rejected };
}

export type ApprovalOutcomes = { events: number; approved: number; declined: number; waiting: number; approvedShare: number | null; declinedShare: number | null; waitingShare: number | null } | null;

/** Of the registrations at approval-needed events: approved (confirmed or waitlisted), declined, still waiting. */
export function approvalOutcomes(rows: OrgEventRow[]): ApprovalOutcomes {
  const approval = rows.filter((row) => row.privacy === "APPROVAL_REQUIRED");
  if (approval.length === 0) return null;
  const approved = approval.reduce((sum, row) => sum + row.going + row.waitlisted, 0);
  const declined = approval.reduce((sum, row) => sum + row.rejected, 0);
  const waiting = approval.reduce((sum, row) => sum + row.pending, 0);
  const total = approved + declined + waiting;
  return { events: approval.length, approved, declined, waiting, approvedShare: percentOf(approved, total), declinedShare: percentOf(declined, total), waitingShare: percentOf(waiting, total) };
}

export type WaitlistDemand = { eventsWithWaitlist: number; waitlistedNow: number; leftOnWaitlistAtFinished: number; finishedWithWaitlist: number };

/**
 * What can be measured about waitlists from current data: how many events
 * have people waiting, and how many were still waiting when their event
 * ended. (How many moved from the waitlist to a place is not recorded yet.)
 */
export function waitlistDemand(rows: OrgEventRow[], now: Date): WaitlistDemand {
  const waiting = rows.filter((row) => row.waitlisted > 0);
  const finished = waiting.filter((row) => row.end <= now);
  return {
    eventsWithWaitlist: waiting.length,
    waitlistedNow: waiting.reduce((sum, row) => sum + row.waitlisted, 0),
    leftOnWaitlistAtFinished: finished.reduce((sum, row) => sum + row.waitlisted, 0),
    finishedWithWaitlist: finished.length,
  };
}

export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export type WeekdayPerformance = { weekday: (typeof WEEKDAYS)[number]; events: number; averageGoing: number | null; turnout: number | null };

/** Finished events by the weekday they started on, in each event's own zone. */
export function weekdayPerformance(rows: OrgEventRow[], now: Date): WeekdayPerformance[] {
  const buckets = WEEKDAYS.map(() => ({ events: 0, going: 0, checkedIn: 0 }));
  for (const row of rows) {
    if (row.end > now) continue;
    const name = cachedDateTimeFormat("en-GB", { timeZone: safeTimeZone(row.timeZone), weekday: "long" }).format(row.start);
    const index = WEEKDAYS.indexOf(name as (typeof WEEKDAYS)[number]);
    if (index === -1) continue;
    const bucket = buckets[index]!;
    bucket.events += 1;
    bucket.going += row.going;
    bucket.checkedIn += row.checkedIn;
  }
  return WEEKDAYS.map((weekday, index) => {
    const bucket = buckets[index]!;
    const turnout = percentOf(bucket.checkedIn, bucket.going);
    return { weekday, events: bucket.events, averageGoing: bucket.events ? Math.round(bucket.going / bucket.events) : null, turnout: turnout == null ? null : Math.min(100, turnout) };
  });
}
