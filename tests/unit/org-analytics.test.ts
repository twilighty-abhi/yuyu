import { describe, expect, it } from "vitest";
import {
  ORG_ANALYTICS_CSV_HEADER,
  orgAnalyticsCsvRow,
  orgAnalyticsWindow,
  orgTotals,
  parseOrgAnalyticsRange,
  parseOrgAnalyticsSort,
  periodColumns,
  repeatAttendance,
  rowFill,
  rowTurnout,
  sortOrgRows,
  type OrgEventRow,
} from "@/lib/orgAnalyticsMetrics";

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
    responded: 10,
    going: 8,
    waitlisted: 1,
    checkedIn: 6,
    crew: 0,
    capacity: null,
    feedback: 3,
    ...overrides,
  };
}

describe("ranges and sorts", () => {
  it("falls back to the defaults for unknown, missing or repeated values", () => {
    expect(parseOrgAnalyticsRange(undefined)).toBe("12m");
    expect(parseOrgAnalyticsRange("forever")).toBe("12m");
    expect(parseOrgAnalyticsRange(["90d", "all"])).toBe("90d");
    expect(parseOrgAnalyticsSort("going")).toBe("going");
    expect(parseOrgAnalyticsSort("title; drop")).toBe("date");
  });

  it("ends every window now and starts calendar windows on UTC days", () => {
    expect(orgAnalyticsWindow("90d", NOW)).toEqual({ from: new Date(NOW.getTime() - 90 * DAY), to: NOW });
    expect(orgAnalyticsWindow("12m", NOW).from).toEqual(new Date(Date.UTC(2025, 11, 24)));
    expect(orgAnalyticsWindow("year", NOW).from).toEqual(new Date(Date.UTC(2026, 0, 1)));
    expect(orgAnalyticsWindow("all", NOW)).toEqual({ from: null, to: NOW });
  });
});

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
    expect(rowFill(row({ id: "b", going: 12, crew: 2, capacity: 20 }))).toBe(50);
    expect(rowFill(row({ id: "c", going: 30, crew: 0, capacity: 20 }))).toBe(100);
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
  });
});

describe("periodColumns", () => {
  it("has one column per UTC month across the window, empty months included", () => {
    const window = orgAnalyticsWindow("90d", NOW);
    const { unit, columns } = periodColumns(
      [row({ id: "a", start: new Date(Date.UTC(2026, 9, 5)), going: 4, checkedIn: 3 }), row({ id: "b", start: new Date(Date.UTC(2026, 9, 25)), going: 6, checkedIn: 1 }), row({ id: "c", start: new Date(Date.UTC(2026, 11, 1)), going: 2, checkedIn: 2 })],
      window,
    );
    expect(unit).toBe("month");
    expect(columns.map((column) => [column.label, column.events, column.going, column.checkedIn])).toEqual([
      ["Sep 26", 0, 0, 0],
      ["Oct 26", 2, 10, 4],
      ["Nov 26", 0, 0, 0],
      ["Dec 26", 1, 2, 2],
    ]);
  });

  it("switches to years for spans over 24 months", () => {
    const { unit, columns } = periodColumns([row({ id: "old", start: new Date(Date.UTC(2022, 5, 1)) }), row({ id: "new", start: new Date(Date.UTC(2026, 5, 1)) })], { from: null, to: NOW });
    expect(unit).toBe("year");
    expect(columns.map((column) => column.label)).toEqual(["2022", "2023", "2024", "2025", "2026"]);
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
    expect(result.buckets).toEqual([
      { label: "1 event", people: 40 },
      { label: "2 events", people: 7 },
      { label: "3–5 events", people: null },
      { label: "6 or more", people: 0 },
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
  it("has one cell per header column, counts only, and blanks for missing values", () => {
    const cells = orgAnalyticsCsvRow(row({ id: "a", kind: "occurrence", title: "=HYPERLINK(\"x\")", start: new Date(Date.UTC(2026, 10, 3, 18, 30)), capacity: null, feedback: null }), NOW);
    expect(cells).toHaveLength(ORG_ANALYTICS_CSV_HEADER.length);
    expect(cells).toEqual(["2026-11-03 18:30", "=HYPERLINK(\"x\")", "Series date", "10", "8", "1", "6", "75", "", "", ""]);
  });
});
