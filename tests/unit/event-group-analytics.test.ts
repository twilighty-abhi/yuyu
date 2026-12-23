import { describe, expect, it } from "vitest";
import {
  MAX_TIMELINE_COLUMNS,
  activityUptake,
  bookingSizes,
  bookingTimeline,
  checkInDays,
  entrySplit,
  eventFill,
  groupFunnel,
  isCountedStatus,
  parseDay,
  peopleMix,
  placesPerPass,
  preBooked,
  suppressSmall,
  type GroupEventStats,
  type PassFunnelCounts,
} from "@/lib/eventGroupAnalyticsMetrics";

/* Pure helpers behind the event group's "How the group is going" section (docs/EVENT_GROUPS.md, "Group analytics"). */

function event(overrides: Partial<GroupEventStats> = {}): GroupEventStats {
  return {
    id: "e1",
    title: "Day 1",
    status: "PUBLISHED",
    role: "MAIN_ENTRY",
    capacity: null,
    confirmed: 0,
    waitlisted: 0,
    pending: 0,
    checkedIn: 0,
    walkIns: 0,
    preBookedCheckedIn: 0,
    mainEntryHolders: 0,
    ...overrides,
  };
}

const funnelCounts = (overrides: Partial<PassFunnelCounts> = {}): PassFunnelCounts => ({
  passes: 20,
  withoutPlaces: 0,
  places: 30,
  mainEntryPlace: 18,
  mainEntryIn: 12,
  activityPlace: 10,
  activityIn: 8,
  mainEntryAndActivityIn: 6,
  ...overrides,
});

describe("small-count suppression", () => {
  it("hides counts of one to four people and keeps zero and five or more", () => {
    expect(suppressSmall(0)).toBe(0);
    for (const count of [1, 2, 3, 4]) expect(suppressSmall(count)).toBeNull();
    expect(suppressSmall(5)).toBe(5);
    expect(suppressSmall(120)).toBe(120);
  });

  it("suppresses booking-size buckets under 5 and averages people per booking", () => {
    const sizes = bookingSizes([
      { people: 1, bookings: 12 },
      { people: 2, bookings: 3 },
      { people: 3, bookings: 5 },
      { people: 6, bookings: 1 },
      { people: 7, bookings: 4 },
    ]);
    expect(sizes.bookings).toBe(25);
    expect(sizes.people).toBe(12 + 6 + 15 + 6 + 28);
    expect(sizes.average).toBe(2.7);
    expect(sizes.buckets.map((bucket) => bucket.count)).toEqual([12, null, 5, 0, 5]);
  });

  it("gives no average without bookings", () => {
    expect(bookingSizes([]).average).toBeNull();
  });

  it("buckets ages and suppresses small age groups, children and minors", () => {
    const mix = peopleMix({ passes: 40, children: 3, minors: 9, age0to4: 2, age5to9: 6, age10to14: 0, age15to17: 1, age18plus: 0, childAgeUnknown: 5 });
    expect(mix.children).toBeNull();
    expect(mix.minors).toBe(9);
    expect(mix.hasAges).toBe(true);
    expect(mix.ageBuckets.map((bucket) => [bucket.label, bucket.count])).toEqual([
      ["0–4", null],
      ["5–9", 6],
      ["10–14", 0],
      ["15–17", null],
      ["18 or over", 0],
      ["Age not given", 5],
    ]);
  });

  it("reports no ages when none were recorded", () => {
    expect(peopleMix({ passes: 10, children: 0, minors: 0, age0to4: 0, age5to9: 0, age10to14: 0, age15to17: 0, age18plus: 0, childAgeUnknown: 0 }).hasAges).toBe(false);
  });
});

describe("uptake and places", () => {
  it("measures an activity's uptake against passes holding a main-entry place", () => {
    expect(activityUptake(event({ role: "ACTIVITY", mainEntryHolders: 9 }), 18)).toBe(50);
    expect(activityUptake(event({ role: "ACTIVITY", mainEntryHolders: 0 }), 18)).toBe(0);
  });

  it("has no uptake for a main entry or without main-entry places", () => {
    expect(activityUptake(event({ role: "MAIN_ENTRY", mainEntryHolders: 5 }), 18)).toBeNull();
    expect(activityUptake(event({ role: "ACTIVITY", mainEntryHolders: 5 }), 0)).toBeNull();
  });

  it("never shows uptake above 100%", () => {
    expect(activityUptake(event({ role: "ACTIVITY", mainEntryHolders: 30 }), 18)).toBe(100);
  });

  it("computes fill only with a capacity", () => {
    expect(eventFill(event({ confirmed: 15, capacity: 20 }))).toBe(75);
    expect(eventFill(event({ confirmed: 15, capacity: null }))).toBeNull();
  });

  it("separates walk-ins from pre-booked places across counted events only", () => {
    expect(preBooked(event({ confirmed: 10, walkIns: 4 }))).toBe(6);
    const split = entrySplit([
      event({ confirmed: 10, walkIns: 4, preBookedCheckedIn: 5 }),
      event({ id: "e2", role: "ACTIVITY", confirmed: 6, walkIns: 0, preBookedCheckedIn: 2 }),
      event({ id: "e3", status: "CANCELLED", confirmed: 50, walkIns: 50 }),
      event({ id: "e4", status: "DRAFT", confirmed: 7 }),
    ]);
    expect(split).toEqual({ walkIns: 4, preBooked: 12, preBookedCheckedIn: 7, walkInShare: 25 });
  });

  it("counts only published and hidden events", () => {
    expect(["PUBLISHED", "HIDDEN", "DRAFT", "CANCELLED"].map(isCountedStatus)).toEqual([true, true, false, false]);
  });

  it("averages places per pass", () => {
    expect(placesPerPass({ passes: 20, places: 30 })).toBe(1.5);
    expect(placesPerPass({ passes: 0, places: 0 })).toBeNull();
  });
});

describe("funnel", () => {
  it("goes from passes to main entry to activity", () => {
    const steps = groupFunnel(funnelCounts(), true, true);
    expect(steps.map((step) => [step.key, step.value, step.percent])).toEqual([
      ["passes", 20, null],
      ["mainEntry", 12, 60],
      ["activity", 6, 30],
    ]);
    expect(steps[1]!.share).toBeCloseTo(0.6);
  });

  it("skips the main entry for a group without one", () => {
    const steps = groupFunnel(funnelCounts(), false, true);
    expect(steps.map((step) => [step.key, step.value])).toEqual([
      ["passes", 20],
      ["activity", 8],
    ]);
  });

  it("stops at the main entry for a group without activities", () => {
    expect(groupFunnel(funnelCounts(), true, false).map((step) => step.key)).toEqual(["passes", "mainEntry"]);
  });

  it("has empty bars without passes", () => {
    const steps = groupFunnel(funnelCounts({ passes: 0, mainEntryIn: 0, mainEntryAndActivityIn: 0 }), true, true);
    expect(steps.every((step) => step.share === 0)).toBe(true);
  });
});

describe("over time", () => {
  it("parses local days and refuses malformed ones", () => {
    expect(parseDay("2026-12-24")).toBe(Date.UTC(2026, 11, 24));
    expect(parseDay("24/12/2026")).toBeNull();
  });

  it("fills empty days between the first and last booking", () => {
    const timeline = bookingTimeline([
      { day: "2026-12-01", bookings: 2, passes: 3 },
      { day: "2026-12-04", bookings: 1, passes: 4 },
    ])!;
    expect(timeline.intervalDays).toBe(1);
    expect(timeline.columns.map((column) => [column.start, column.passes])).toEqual([
      ["2026-12-01", 3],
      ["2026-12-02", 0],
      ["2026-12-03", 0],
      ["2026-12-04", 4],
    ]);
    expect(timeline.bookings).toBe(3);
    expect(timeline.passes).toBe(7);
    expect(timeline.largest).toBe(4);
  });

  it("groups a long span into at most the column limit without losing counts", () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({ day: new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString().slice(0, 10), bookings: 1, passes: 2 }));
    const timeline = bookingTimeline(rows)!;
    expect(timeline.columns.length).toBeLessThanOrEqual(MAX_TIMELINE_COLUMNS);
    expect(timeline.intervalDays).toBe(4);
    expect(timeline.columns.reduce((sum, column) => sum + column.passes, 0)).toBe(200);
    expect(timeline.columns.at(-1)!.end).toBe("2026-04-10");
  });

  it("has no timeline without bookings", () => {
    expect(bookingTimeline([])).toBeNull();
    expect(bookingTimeline([{ day: "bad", bookings: 1, passes: 1 }])).toBeNull();
  });

  it("sorts check-in days and adds totals", () => {
    expect(
      checkInDays([
        { day: "2026-12-02", mainEntry: 3, activities: 1 },
        { day: "2026-12-01", mainEntry: 5, activities: 0 },
        { day: "nope", mainEntry: 1, activities: 1 },
      ]),
    ).toEqual([
      { day: "2026-12-01", mainEntry: 5, activities: 0, total: 5 },
      { day: "2026-12-02", mainEntry: 3, activities: 1, total: 4 },
    ]);
  });
});
