/*
 * Pure helpers for event-group analytics (docs/EVENT_GROUPS.md, "Group
 * analytics"). Free of Prisma and React so they can be unit-tested. Every
 * value is a count or a share of counts: never a name, email, scan code,
 * pass link or answer. The loader is lib/eventGroupAnalytics.ts.
 */

const DAY_MS = 86_400_000;

/** Counts of people smaller than this are shown as "fewer than 5", so a bucket never points at one or two people. */
export const SMALL_GROUP = 5;

/** A people count, or null when it is 1–4 and must be shown as "fewer than 5". Zero stays zero. */
export function suppressSmall(count: number): number | null {
  return count > 0 && count < SMALL_GROUP ? null : count;
}

export function percentOf(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 100);
}

/** Events whose numbers go into the group totals: drafts and cancelled events are listed but left out. */
export const COUNTED_EVENT_STATUSES = ["PUBLISHED", "HIDDEN"] as const;

export function isCountedStatus(status: string): boolean {
  return (COUNTED_EVENT_STATUSES as readonly string[]).includes(status);
}

/* ---------- Member events ---------- */

export type GroupEventStats = {
  id: string;
  title: string;
  status: string;
  role: "MAIN_ENTRY" | "ACTIVITY";
  capacity: number | null;
  /** Confirmed registrations (crew left out), walk-ins included. */
  confirmed: number;
  waitlisted: number;
  pending: number;
  /** Confirmed registrations checked in (for a per-day event: on one or more days). */
  checkedIn: number;
  /** Confirmed registrations added at the door by a pass scan. */
  walkIns: number;
  /** Confirmed registrations made before the day (not walk-ins) and checked in. */
  preBookedCheckedIn: number;
  /** Activities only: confirmed passes here that also hold a confirmed main-entry place. */
  mainEntryHolders: number;
};

/** Share of places taken, or null when the event has no capacity. */
export function eventFill(event: Pick<GroupEventStats, "confirmed" | "capacity">): number | null {
  if (event.capacity == null || event.capacity <= 0) return null;
  return percentOf(event.confirmed, event.capacity);
}

/** Pre-booked places: confirmed registrations that were not walk-ins. */
export function preBooked(event: Pick<GroupEventStats, "confirmed" | "walkIns">): number {
  return Math.max(0, event.confirmed - event.walkIns);
}

/**
 * Activity uptake: the share of passes with a confirmed main-entry place that
 * also hold a confirmed place at this activity. Null for a main entry, or when
 * no pass holds a main-entry place (a group without one, or before bookings).
 */
export function activityUptake(event: Pick<GroupEventStats, "role" | "mainEntryHolders">, mainEntryPasses: number): number | null {
  if (event.role !== "ACTIVITY" || mainEntryPasses <= 0) return null;
  return Math.min(100, percentOf(event.mainEntryHolders, mainEntryPasses) ?? 0);
}

export type EntrySplit = { walkIns: number; preBooked: number; preBookedCheckedIn: number; walkInShare: number | null };

/** Walk-ins against pre-booked places across the counted events. */
export function entrySplit(events: GroupEventStats[]): EntrySplit {
  const counted = events.filter((event) => isCountedStatus(event.status));
  const walkIns = counted.reduce((sum, event) => sum + event.walkIns, 0);
  const booked = counted.reduce((sum, event) => sum + preBooked(event), 0);
  const preBookedCheckedIn = counted.reduce((sum, event) => sum + event.preBookedCheckedIn, 0);
  return { walkIns, preBooked: booked, preBookedCheckedIn, walkInShare: percentOf(walkIns, walkIns + booked) };
}

/* ---------- People per booking ---------- */

export type Bucket = { label: string; count: number | null };
export type BookingSizes = { bookings: number; people: number; average: number | null; buckets: Bucket[] };

/** Bookings by how many passes (people) each holds; bucket counts under 5 are null. */
export function bookingSizes(rows: Array<{ people: number; bookings: number }>): BookingSizes {
  const bookings = rows.reduce((sum, row) => sum + row.bookings, 0);
  const people = rows.reduce((sum, row) => sum + row.people * row.bookings, 0);
  const sum = (min: number, max: number) => rows.filter((row) => row.people >= min && row.people <= max).reduce((total, row) => total + row.bookings, 0);
  return {
    bookings,
    people,
    average: bookings > 0 ? Math.round((people / bookings) * 10) / 10 : null,
    buckets: [
      { label: "1 person", count: suppressSmall(sum(1, 1)) },
      { label: "2 people", count: suppressSmall(sum(2, 2)) },
      { label: "3 people", count: suppressSmall(sum(3, 3)) },
      { label: "4 people", count: suppressSmall(sum(4, 4)) },
      { label: "5 or more", count: suppressSmall(sum(5, Number.MAX_SAFE_INTEGER)) },
    ],
  };
}

/* ---------- Children and minors ---------- */

export type PassCounts = {
  passes: number;
  children: number;
  minors: number;
  age0to4: number;
  age5to9: number;
  age10to14: number;
  age15to17: number;
  age18plus: number;
  /** Children whose age was not asked or has been removed. */
  childAgeUnknown: number;
};

export type PeopleMix = { passes: number; children: number | null; minors: number | null; ageBuckets: Bucket[]; hasAges: boolean };

export function peopleMix(counts: PassCounts): PeopleMix {
  const aged = counts.age0to4 + counts.age5to9 + counts.age10to14 + counts.age15to17 + counts.age18plus;
  return {
    passes: counts.passes,
    children: suppressSmall(counts.children),
    minors: suppressSmall(counts.minors),
    hasAges: aged > 0,
    ageBuckets: [
      { label: "0–4", count: suppressSmall(counts.age0to4) },
      { label: "5–9", count: suppressSmall(counts.age5to9) },
      { label: "10–14", count: suppressSmall(counts.age10to14) },
      { label: "15–17", count: suppressSmall(counts.age15to17) },
      { label: "18 or over", count: suppressSmall(counts.age18plus) },
      { label: "Age not given", count: suppressSmall(counts.childAgeUnknown) },
    ],
  };
}

/* ---------- Funnel ---------- */

export type PassFunnelCounts = {
  passes: number;
  /** Passes with no confirmed place at any counted event (every place cancelled, or walk-in only so far). */
  withoutPlaces: number;
  /** Confirmed places across the counted events. */
  places: number;
  mainEntryPlace: number;
  mainEntryIn: number;
  activityPlace: number;
  activityIn: number;
  mainEntryAndActivityIn: number;
};

export type GroupFunnelStep = { key: "passes" | "mainEntry" | "activity"; label: string; hint: string; value: number; percent: number | null; share: number };

/**
 * Passes, then passes checked in at a main entry, then those of them who
 * were also checked in at an activity. A group without a main entry goes
 * straight from passes to passes checked in at an activity; one without
 * activities stops at the main entry.
 */
export function groupFunnel(counts: PassFunnelCounts, hasMainEntry: boolean, hasActivity: boolean): GroupFunnelStep[] {
  const share = (value: number) => (counts.passes > 0 ? Math.min(1, value / counts.passes) : 0);
  const steps: GroupFunnelStep[] = [{ key: "passes", label: "Passes", hint: "Everyone registered through the group", value: counts.passes, percent: null, share: counts.passes > 0 ? 1 : 0 }];
  if (hasMainEntry) {
    steps.push({ key: "mainEntry", label: "Checked in at a main entry", hint: "Scanned in at a day or gate", value: counts.mainEntryIn, percent: percentOf(counts.mainEntryIn, counts.passes), share: share(counts.mainEntryIn) });
  }
  if (hasActivity) {
    const value = hasMainEntry ? counts.mainEntryAndActivityIn : counts.activityIn;
    steps.push({
      key: "activity",
      label: "Joined an activity",
      hint: hasMainEntry ? "Of them, also checked in at an activity" : "Checked in at one or more activities",
      value,
      percent: percentOf(value, counts.passes),
      share: share(value),
    });
  }
  return steps;
}

/** Average confirmed places per pass, one decimal; null without passes. */
export function placesPerPass(counts: Pick<PassFunnelCounts, "passes" | "places">): number | null {
  if (counts.passes <= 0) return null;
  return Math.round((counts.places / counts.passes) * 10) / 10;
}

/* ---------- Over time ---------- */

/** `YYYY-MM-DD` to the UTC midnight it names, or null when malformed. */
export function parseDay(day: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(at) ? null : at;
}

export function formatDayKey(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export const MAX_TIMELINE_COLUMNS = 28;

export type BookingDay = { day: string; bookings: number; passes: number };
export type BookingColumn = { start: string; end: string; bookings: number; passes: number };
export type BookingTimeline = { columns: BookingColumn[]; intervalDays: number; largest: number; bookings: number; passes: number };

/**
 * Bookings and passes per day (or per run of days, so there are at most
 * MAX_TIMELINE_COLUMNS columns) from the first booking day to the last.
 * Days are the group's local dates as `YYYY-MM-DD`; empty days are zero.
 */
export function bookingTimeline(rows: BookingDay[]): BookingTimeline | null {
  const days = rows.flatMap((row) => {
    const at = parseDay(row.day);
    return at == null ? [] : [{ at, bookings: row.bookings, passes: row.passes }];
  });
  if (days.length === 0) return null;
  const first = Math.min(...days.map((day) => day.at));
  const last = Math.max(...days.map((day) => day.at));
  const spanDays = Math.round((last - first) / DAY_MS) + 1;
  const intervalDays = Math.max(1, Math.ceil(spanDays / MAX_TIMELINE_COLUMNS));
  const count = Math.ceil(spanDays / intervalDays);
  const columns: BookingColumn[] = Array.from({ length: count }, (_, index) => {
    const start = first + index * intervalDays * DAY_MS;
    const end = Math.min(last, start + (intervalDays - 1) * DAY_MS);
    return { start: formatDayKey(start), end: formatDayKey(end), bookings: 0, passes: 0 };
  });
  for (const day of days) {
    const column = columns[Math.floor(Math.round((day.at - first) / DAY_MS) / intervalDays)]!;
    column.bookings += day.bookings;
    column.passes += day.passes;
  }
  return {
    columns,
    intervalDays,
    largest: Math.max(1, ...columns.map((column) => column.passes)),
    bookings: days.reduce((sum, day) => sum + day.bookings, 0),
    passes: days.reduce((sum, day) => sum + day.passes, 0),
  };
}

export type CheckInDay = { day: string; mainEntry: number; activities: number };

/** Check-ins per local day, oldest first, with a total; malformed days are dropped. */
export function checkInDays(rows: CheckInDay[]): Array<CheckInDay & { total: number }> {
  return rows
    .filter((row) => parseDay(row.day) != null)
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((row) => ({ ...row, total: row.mainEntry + row.activities }));
}
