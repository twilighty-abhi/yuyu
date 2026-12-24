import { describe, expect, it } from "vitest";
import {
  audienceSize,
  bucketColumns,
  bucketPlan,
  countDelta,
  deltaWords,
  filterRowsBySize,
  guardSmall,
  orgTotals,
  rateDelta,
  repeatAttendance,
  rowFill,
  rowTurnout,
  sortOrgRows,
  suppressSplit,
  type OrgEventRow,
} from "@/lib/orgAnalyticsMetrics";
import { ORG_ANALYTICS_CSV_HEADER, orgAnalyticsCsvRow } from "@/lib/orgAnalytics/csv";
import { resolveWindow } from "@/lib/orgAnalytics/filters";

const NOW = new Date(Date.UTC(2026, 11, 24, 12, 0));
const DAY = 86_400_000;

function row(overrides: Partial<OrgEventRow> & { id: string }): OrgEventRow {
  const start = overrides.start ?? new Date(NOW.getTime() - 10 * DAY);
  return {
    kind: "event",
    title: `Event ${overrides.id}`,
    start,
    end: overrides.end ?? new Date(start.getTime() + 3 * 3_600_000),
    timeZone: "UTC",
    tags: [],
    isOnline: false,
    privacy: "PUBLIC",
    grouped: false,
    team: false,
    responded: 10,
    going: 8,
    waitlisted: 1,
    checkedIn: 6,
    pending: 0,
    rejected: 0,
    crew: 0,
    goingIncludesCrew: false,
    capacity: null,
    feedback: 3,
    ...overrides,
  };
}

describe("turnout, fill and totals", () => {
  it("waits for the end or a check-in before showing turnout, and never goes over 100%", () => {
    const running = row({ id: "a", start: new Date(NOW.getTime() - 3_600_000), end: new Date(NOW.getTime() + 3_600_000), checkedIn: 0 });
    expect(rowTurnout(running, NOW)).toBeNull();
    expect(rowTurnout({ ...running, checkedIn: 2 }, NOW)).toBe(25);
    expect(rowTurnout(row({ id: "b", going: 2, checkedIn: 5 }), NOW)).toBe(100);
    expect(rowTurnout(row({ id: "c", going: 0, checkedIn: 0 }), NOW)).toBeNull();
  });

  it("measures fill without crew, and only with a capacity", () => {
    expect(rowFill(row({ id: "a", capacity: null }))).toBeNull();
    // Crew already left out of going (the default): nothing more to take off.
    expect(rowFill(row({ id: "b", going: 10, crew: 2, capacity: 20 }))).toBe(50);
    // Crew included in going: taken off again for fill.
    expect(rowFill(row({ id: "b2", going: 12, crew: 2, goingIncludesCrew: true, capacity: 20 }))).toBe(50);
    expect(rowFill(row({ id: "c", going: 30, crew: 0, capacity: 20 }))).toBe(100);
    expect(audienceSize({ going: 12, crew: 2, goingIncludesCrew: true })).toBe(10);
    expect(audienceSize({ going: 12, crew: 2, goingIncludesCrew: false })).toBe(12);
  });

  it("counts turnout and no-shows at finished events only, and feedback only where there is a form", () => {
    const totals = orgTotals(
      [
        row({ id: "done", going: 10, checkedIn: 8, feedback: 4 }),
        row({ id: "series", kind: "occurrence", going: 10, checkedIn: 2, feedback: null }),
        row({ id: "running", start: new Date(NOW.getTime() - 3_600_000), end: new Date(NOW.getTime() + 3_600_000), going: 50, checkedIn: 1, feedback: 0 }),
      ],
      NOW,
    );
    expect(totals).toMatchObject({ events: 3, going: 70, checkedIn: 11, noShows: 10, feedback: 4 });
    expect(totals.turnout).toBe(50);
    // 4 responses from the 9 people checked in at events with a form.
    expect(totals.feedbackRate).toBe(44);
    expect(totals.unfinished).toBe(1);
  });

  it("hides turnout, no-shows and the feedback rate when counting activity", () => {
    const totals = orgTotals([row({ id: "a", going: 10, checkedIn: 8, feedback: 4, waitlisted: 2, pending: 1, rejected: 3 })], NOW, "activity");
    expect(totals).toMatchObject({ turnout: null, noShows: null, feedbackRate: null, feedback: 4, waitlisted: 2, pending: 1, rejected: 3 });
  });
});

describe("size filter", () => {
  const rows = [row({ id: "tiny", going: 3 }), row({ id: "mid", going: 120 }), row({ id: "crewed", going: 52, crew: 3, goingIncludesCrew: true }), row({ id: "huge", going: 1500 })];
  it("keeps events in the band by people going without crew", () => {
    expect(filterRowsBySize(rows, { size: "all", minPeople: null, maxPeople: null })).toHaveLength(4);
    expect(filterRowsBySize(rows, { size: "s", minPeople: null, maxPeople: null }).map((entry) => entry.id)).toEqual(["tiny", "crewed"]);
    expect(filterRowsBySize(rows, { size: "m", minPeople: null, maxPeople: null }).map((entry) => entry.id)).toEqual(["mid"]);
    expect(filterRowsBySize(rows, { size: "xl", minPeople: null, maxPeople: null }).map((entry) => entry.id)).toEqual(["huge"]);
  });
  it("lets exact numbers win over the band", () => {
    expect(filterRowsBySize(rows, { size: "s", minPeople: 100, maxPeople: null }).map((entry) => entry.id)).toEqual(["mid", "huge"]);
    expect(filterRowsBySize(rows, { size: "all", minPeople: null, maxPeople: 48 }).map((entry) => entry.id)).toEqual(["tiny"]);
    expect(filterRowsBySize(rows, { size: "all", minPeople: 49, maxPeople: 49 }).map((entry) => entry.id)).toEqual(["crewed"]);
  });
});

describe("deltas", () => {
  it("shows counts as relative change and rates as points, and hides small bases", () => {
    expect(countDelta(112, 100)).toEqual({ kind: "relative", value: 12, direction: "up" });
    expect(countDelta(80, 100)).toEqual({ kind: "relative", value: -20, direction: "down" });
    expect(countDelta(10, 4)).toBeNull();
    expect(countDelta(10, 0)).toBeNull();
    expect(rateDelta(64, 60, 40)).toEqual({ kind: "points", value: 4, direction: "up" });
    expect(rateDelta(64, 60, 4)).toBeNull();
    expect(rateDelta(null, 60, 40)).toBeNull();
    expect(deltaWords({ kind: "relative", value: -20, direction: "down" })).toBe("down 20 percent");
    expect(deltaWords({ kind: "points", value: 1, direction: "up" })).toBe("up 1 point");
    expect(deltaWords({ kind: "points", value: 0, direction: "same" })).toBe("no change");
  });
});

describe("small groups", () => {
  it("hides 1 to 4", () => {
    expect([0, 1, 4, 5, 120].map(guardSmall)).toEqual([0, null, null, 5, 120]);
  });
  it("hides one more part when a single hidden part could be worked out from the total", () => {
    expect(suppressSplit([3, 120])).toEqual([
      { value: null, masked: "small" },
      { value: null, masked: "complement" },
    ]);
    expect(suppressSplit([3, 50, 9, 0])).toEqual([
      { value: null, masked: "small" },
      { value: 50, masked: null },
      { value: null, masked: "complement" },
      { value: 0, masked: null },
    ]);
    // Two hidden parts already protect each other.
    expect(suppressSplit([2, 3, 40]).map((part) => part.value)).toEqual([null, null, 40]);
    expect(suppressSplit([10, 20]).map((part) => part.masked)).toEqual([null, null]);
  });
});

describe("bucketColumns", () => {
  it("has one column per month in the window's zone, empty months included", () => {
    const window = resolveWindow({ range: "90d", from: null, to: null, tz: "UTC", compare: "off" }, NOW);
    const plan = bucketPlan(window, null, "UTC");
    expect(plan.unit).toBe("week");
    const monthly = bucketPlan({ fromDay: "2026-09-26", toDay: "2026-12-24" }, null, "UTC");
    expect(monthly.unit).toBe("week");
    const months = bucketPlan({ fromDay: "2026-06-01", toDay: "2026-12-24" }, null, "UTC");
    expect(months.unit).toBe("month");
    const columns = bucketColumns(
      [row({ id: "a", start: new Date(Date.UTC(2026, 9, 5)), going: 4, checkedIn: 3 }), row({ id: "b", start: new Date(Date.UTC(2026, 9, 25)), going: 6, checkedIn: 1 }), row({ id: "c", start: new Date(Date.UTC(2026, 11, 1)), going: 2, checkedIn: 2 })],
      { ...months, fromDay: "2026-09-01", keys: months.keys.filter((key) => key.key >= "2026-09") },
      "UTC",
      NOW,
    );
    expect(columns.map((column) => [column.label, column.events, column.going, column.checkedIn])).toEqual([
      ["Sep 26", 0, 0, 0],
      ["Oct 26", 2, 10, 4],
      ["Nov 26", 0, 0, 0],
      ["Dec 26", 1, 2, 2],
    ]);
    // Oct: 10 going, 4 checked in at finished events → 60% no-shows. Dec has too small a base.
    expect(columns[1]!.noShowRate).toBe(60);
    expect(columns[3]!.noShowRate).toBeNull();
  });

  it("buckets by the local day: 23:30 UTC is the next day in Asia/Kolkata", () => {
    const plan = bucketPlan({ fromDay: "2026-03-01", toDay: "2026-03-03" }, null, "Asia/Kolkata");
    expect(plan.unit).toBe("day");
    const columns = bucketColumns([row({ id: "late", start: new Date(Date.UTC(2026, 2, 1, 23, 30)), going: 7 })], plan, "Asia/Kolkata", NOW);
    expect(columns.map((column) => column.going)).toEqual([0, 7, 0]);
    expect(bucketColumns([row({ id: "late", start: new Date(Date.UTC(2026, 2, 1, 23, 30)), going: 7 })], plan, "UTC", NOW).map((column) => column.going)).toEqual([7, 0, 0]);
  });

  it("starts all time at the earliest event and switches to years past 36 months", () => {
    const plan = bucketPlan({ fromDay: null, toDay: "2026-12-24" }, new Date(Date.UTC(2022, 5, 1)), "UTC");
    expect(plan.unit).toBe("year");
    expect(plan.keys.map((key) => key.label)).toEqual(["2022", "2023", "2024", "2025", "2026"]);
  });
});

describe("repeatAttendance", () => {
  it("adds people up by how many events they had a place at and hides groups under 5", () => {
    const result = repeatAttendance(
      [
        { events: 1, people: 40 },
        { events: 2, people: 7 },
        { events: 3, people: 2 },
        { events: 4, people: 1 },
        { events: 9, people: 0 },
      ],
      [
        { events: 1, people: 30 },
        { events: 2, people: 4 },
      ],
    );
    expect(result).toMatchObject({ people: 50, repeat: 10, repeatShare: 20, cameBack: 4 });
    // 3 people at 3–5 events is hidden; so is the smallest other group, or 50 − 40 − 7 would give it away.
    expect(result.buckets).toEqual([
      { label: "1 event", people: 40, masked: null },
      { label: "2 events", people: null, masked: "complement" },
      { label: "3–5 events", people: null, masked: "small" },
      { label: "6 or more", people: 0, masked: null },
    ]);
  });

  it("is empty without any registrations", () => {
    expect(repeatAttendance([], [])).toMatchObject({ people: 0, repeat: 0, repeatShare: null, cameBack: 0 });
  });
});

describe("sortOrgRows", () => {
  const rows = [
    row({ id: "old-big", start: new Date(NOW.getTime() - 30 * DAY), going: 50, checkedIn: 10, capacity: 100 }),
    row({ id: "new-small", start: new Date(NOW.getTime() - 2 * DAY), going: 5, checkedIn: 5, capacity: null, feedback: null }),
    row({ id: "mid", start: new Date(NOW.getTime() - 10 * DAY), going: 20, checkedIn: 15, capacity: 20 }),
  ];

  it("sorts newest first by default and largest first otherwise, with missing values last", () => {
    expect(sortOrgRows(rows, "date", NOW).map((entry) => entry.id)).toEqual(["new-small", "mid", "old-big"]);
    expect(sortOrgRows(rows, "going", NOW).map((entry) => entry.id)).toEqual(["old-big", "mid", "new-small"]);
    expect(sortOrgRows(rows, "turnout", NOW).map((entry) => entry.id)).toEqual(["new-small", "mid", "old-big"]);
    expect(sortOrgRows(rows, "fill", NOW).map((entry) => entry.id)).toEqual(["mid", "old-big", "new-small"]);
    expect(sortOrgRows(rows, "feedback", NOW).at(-1)!.id).toBe("new-small");
  });
});

describe("CSV rows", () => {
  it("keeps the first eleven columns in their original order and appends the new ones", () => {
    expect(ORG_ANALYTICS_CSV_HEADER.slice(0, 11)).toEqual(["Start (UTC)", "Event", "Kind", "Registrations", "Going", "Waitlist", "Checked in", "Turnout %", "Capacity", "Full %", "Feedback responses"]);
    expect(ORG_ANALYTICS_CSV_HEADER.slice(11)).toEqual(["Start (local, event zone)", "Type", "Tags", "Format", "Privacy", "Pending approval", "Declined", "Crew", "Sign-ups in range"]);
  });

  it("has one cell per header column, counts only, and blanks for missing values", () => {
    const cells = orgAnalyticsCsvRow(row({ id: "a", kind: "occurrence", title: "=HYPERLINK(\"x\")", start: new Date(Date.UTC(2026, 10, 3, 18, 30)), capacity: null, feedback: null }), NOW);
    expect(cells).toHaveLength(ORG_ANALYTICS_CSV_HEADER.length);
    expect(cells.slice(0, 11)).toEqual(["2026-11-03 18:30", "=HYPERLINK(\"x\")", "Series date", "10", "8", "1", "6", "75", "", "", ""]);
    expect(cells.slice(11)).toEqual(["2026-11-03T18:30:00+00:00", "Series date", "", "", "Public", "0", "0", "0", ""]);
  });

  it("describes events, and leaves turnout and fill out when counting activity", () => {
    const event = row({ id: "b", title: "Meetup", timeZone: "Asia/Kolkata", start: new Date(Date.UTC(2026, 10, 3, 18, 30)), tags: ["ai", "meetup"], isOnline: true, grouped: true, privacy: "APPROVAL_REQUIRED", capacity: 20, pending: 2, rejected: 1, crew: 3 });
    const held = orgAnalyticsCsvRow(event, NOW);
    expect(held.slice(11)).toEqual(["2026-11-04T00:00:00+05:30", "Event in a group", "ai; meetup", "Online", "Approval needed", "2", "1", "3", ""]);
    const activity = orgAnalyticsCsvRow(event, NOW, "activity");
    expect(activity[7]).toBe("");
    expect(activity[9]).toBe("");
    expect(activity.at(-1)).toBe("10");
  });
});
