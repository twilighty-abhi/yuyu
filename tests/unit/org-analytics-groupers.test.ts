import { describe, expect, it } from "vitest";
import { approvalOutcomes, byFormat, byPrivacy, perTag, statusMix, topEvents, waitlistDemand, weekdayPerformance } from "@/lib/orgAnalytics/compare";
import { bucketPlan, groupDays, type OrgEventRow } from "@/lib/orgAnalyticsMetrics";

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
    responded: 12,
    going: 10,
    waitlisted: 0,
    pending: 0,
    rejected: 0,
    checkedIn: 8,
    crew: 0,
    goingIncludesCrew: false,
    capacity: null,
    feedback: null,
    ...overrides,
  };
}

describe("top events", () => {
  it("ranks by each measure, needs 10 going for turnout, and skips unfinished events there", () => {
    const rows = [
      row({ id: "tiny-perfect", going: 4, checkedIn: 4 }),
      row({ id: "big", going: 200, checkedIn: 150, capacity: 250, feedback: 40 }),
      row({ id: "good", going: 20, checkedIn: 19, capacity: 20, feedback: 3 }),
      row({ id: "running", start: new Date(NOW.getTime() - 3_600_000), end: new Date(NOW.getTime() + 3_600_000), going: 50, checkedIn: 50 }),
    ];
    const top = topEvents(rows, NOW);
    expect(top.turnout.map((entry) => entry.id)).toEqual(["good", "big"]);
    expect(top.going.map((entry) => entry.id)[0]).toBe("big");
    expect(top.fill.map((entry) => [entry.id, entry.value])).toEqual([
      ["good", 100],
      ["big", 80],
    ]);
    expect(top.feedback.map((entry) => entry.id)).toEqual(["big", "good"]);
  });
});

describe("group comparisons", () => {
  const rows = [
    row({ id: "a", tags: ["ai", "meetup"], isOnline: true, going: 10, checkedIn: 5, feedback: 2 }),
    row({ id: "b", tags: ["ai"], going: 30, checkedIn: 15, capacity: 60 }),
    row({ id: "c", privacy: "APPROVAL_REQUIRED", going: 6, pending: 3, rejected: 1, waitlisted: 2 }),
    row({ id: "s", kind: "occurrence", going: 4, checkedIn: 4 }),
  ];

  it("counts an event under each of its tags, then events without a tag; series dates are left out", () => {
    const tags = perTag(rows, NOW);
    expect(tags.map((group) => [group.label, group.events, group.going])).toEqual([
      ["ai", 2, 40],
      ["meetup", 1, 10],
      ["No tag", 1, 6],
    ]);
    expect(tags[0]!.turnout).toBe(50);
    expect(tags[0]!.fill).toBe(50);
    expect(tags[1]!.feedbackRate).toBe(40);
  });

  it("splits by format and privacy", () => {
    expect(byFormat(rows, NOW).map((group) => [group.key, group.events])).toEqual([
      ["online", 1],
      ["inperson", 3],
    ]);
    expect(byPrivacy(rows, NOW).map((group) => [group.label, group.events])).toEqual([
      ["Public", 3],
      ["Approval needed", 1],
    ]);
  });

  it("adds up statuses, approval decisions and waitlists", () => {
    expect(statusMix(rows)).toEqual({ confirmed: 50, waitlisted: 2, pending: 3, rejected: 1, total: 56 });
    expect(approvalOutcomes(rows)).toMatchObject({ events: 1, approved: 8, declined: 1, waiting: 3, approvedShare: 67 });
    expect(approvalOutcomes([row({ id: "x" })])).toBeNull();
    expect(waitlistDemand(rows, NOW)).toEqual({ eventsWithWaitlist: 1, waitlistedNow: 2, leftOnWaitlistAtFinished: 2, finishedWithWaitlist: 1 });
  });

  it("groups finished events by start weekday in each event's own zone", () => {
    // Monday 21 Dec 2026, 22:00 UTC is already Tuesday in Asia/Kolkata.
    const monday = new Date(Date.UTC(2026, 11, 21, 22, 0));
    const days = weekdayPerformance([row({ id: "utc", start: monday, going: 10, checkedIn: 5 }), row({ id: "ist", start: monday, timeZone: "Asia/Kolkata", going: 20, checkedIn: 20 })], NOW);
    expect(days.find((day) => day.weekday === "Monday")).toMatchObject({ events: 1, averageGoing: 10, turnout: 50 });
    expect(days.find((day) => day.weekday === "Tuesday")).toMatchObject({ events: 1, averageGoing: 20, turnout: 100 });
    expect(days.find((day) => day.weekday === "Sunday")).toMatchObject({ events: 0, averageGoing: null, turnout: null });
  });
});

describe("daily series into buckets", () => {
  it("adds days into the plan's buckets, keeping empty ones", () => {
    const plan = bucketPlan({ fromDay: "2026-12-01", toDay: "2026-12-31" }, null, "UTC");
    const columns = groupDays(plan, [
      { day: "2026-12-01", registrations: 2, going: 1, checkedIn: 0 },
      { day: "2026-12-03", registrations: 5, going: 5, checkedIn: 4 },
    ]);
    expect(columns).toHaveLength(31);
    expect(columns[0]).toMatchObject({ registrations: 2, going: 1 });
    expect(columns[2]).toMatchObject({ registrations: 5, checkedIn: 4 });
  });
});
