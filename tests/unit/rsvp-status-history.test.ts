import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RSVP_CHANGE_REASONS } from "@/lib/rsvpStatusHistory";
import { cancelGroup, foldCancellations, formatWait, historyTimeline, localDayKey, share } from "@/components/event-dashboard/analytics/statusHistory";

/*
 * Registration status history: the reason list matches the database CHECK
 * and trigger, and the Analytics section's pure folding (cancellation
 * groups and timing, the per-day chart, durations) behaves at the edges.
 */

const migration = readFileSync(join(process.cwd(), "prisma/migrations/20270113000000_rsvp_status_changes/migration.sql"), "utf8");

function quotedList(source: string): string[] {
  return [...source.matchAll(/'([a-z-]+)'/g)].map((match) => match[1]!);
}

describe("reason list", () => {
  it("matches the CHECK constraint exactly", () => {
    const check = migration.match(/"RsvpStatusChange_known_reason" CHECK \("reason" IN \(([\s\S]*?)\)\)/);
    expect(check).not.toBeNull();
    expect(quotedList(check![1]!).sort()).toEqual([...RSVP_CHANGE_REASONS].sort());
  });

  it("matches the trigger's accepted values (everything but 'unknown', its fallback)", () => {
    const trigger = migration.match(/change_reason NOT IN \(([\s\S]*?)\) THEN/);
    expect(trigger).not.toBeNull();
    expect(quotedList(trigger![1]!).sort()).toEqual(RSVP_CHANGE_REASONS.filter((reason) => reason !== "unknown").sort());
  });

  it("never fails a write: the trigger catches every error and only warns with the SQLSTATE", () => {
    expect(migration).toMatch(/EXCEPTION WHEN OTHERS THEN\s+RAISE WARNING 'rsvp_status_history: change not recorded \(SQLSTATE %\)', SQLSTATE;/);
    expect(migration).not.toMatch(/REFERENCES/);
  });
});

describe("cancellations", () => {
  it("groups reasons", () => {
    expect(cancelGroup("guest-cancel")).toBe("guest");
    expect(cancelGroup("pass-cancel")).toBe("guest");
    expect(cancelGroup("attendance-decline")).toBe("attendance");
    expect(cancelGroup("organiser-remove")).toBe("organiser");
    expect(cancelGroup("team")).toBe("other");
    expect(cancelGroup("unknown")).toBe("other");
  });

  it("folds rows into totals and ordered timing buckets, skipping empty ones", () => {
    const summary = foldCancellations([
      { reason: "guest-cancel", bucket: "last-day", count: 3 },
      { reason: "pass-cancel", bucket: "last-day", count: 1 },
      { reason: "organiser-remove", bucket: "15-plus", count: 2 },
      { reason: "attendance-decline", bucket: "1-2", count: 4 },
      { reason: "unknown", bucket: "after-start", count: 0 },
    ]);
    expect(summary.total).toBe(10);
    expect(summary.byGroup).toEqual({ guest: 4, attendance: 4, organiser: 2, other: 0 });
    expect(summary.groups).toEqual(["guest", "attendance", "organiser"]);
    expect(summary.buckets.map((bucket) => [bucket.key, bucket.total])).toEqual([
      ["15-plus", 2],
      ["1-2", 4],
      ["last-day", 4],
    ]);
  });

  it("is empty with no rows", () => {
    expect(foldCancellations([])).toMatchObject({ total: 0, buckets: [], groups: [] });
  });
});

describe("historyTimeline", () => {
  it("fills every day from the first change to the last day, one column per day", () => {
    const timeline = historyTimeline(
      [
        { day: "2027-01-10", signUps: 3, removed: 0 },
        { day: "2027-01-12", signUps: 1, removed: 2 },
      ],
      "2027-01-13",
    );
    expect(timeline).toMatchObject({ intervalDays: 1, signUps: 4, removed: 2, largest: 3 });
    expect(timeline!.columns.map((column) => [column.label, column.signUps, column.removed])).toEqual([
      ["10 Jan", 3, 0],
      ["11 Jan", 0, 0],
      ["12 Jan", 1, 2],
      ["13 Jan", 0, 0],
    ]);
  });

  it("groups long spans into at most 14 columns, ending on the last day", () => {
    // 1 Jan to 28 Feb, one sign-up a day; the span runs to 1 Mar (60 days).
    const days = Array.from({ length: 59 }, (_, index) => ({ day: new Date(Date.UTC(2027, 0, 1 + index)).toISOString().slice(0, 10), signUps: 1, removed: 0 }));
    const timeline = historyTimeline(days, "2027-03-01");
    expect(timeline!.columns.length).toBeLessThanOrEqual(14);
    expect(timeline!.intervalDays).toBe(5);
    expect(timeline!.signUps).toBe(59);
    expect(timeline!.columns.at(-1)!.label).toBe("25 Feb – 1 Mar");
  });

  it("leaves out days after the last day, and is null with nothing to show", () => {
    expect(historyTimeline([{ day: "2027-02-01", signUps: 2, removed: 0 }], "2027-01-31")).toBeNull();
    expect(historyTimeline([{ day: "2027-01-01", signUps: 0, removed: 0 }], "2027-01-31")).toBeNull();
    expect(historyTimeline([], "2027-01-31")).toBeNull();
  });
});

describe("formatting", () => {
  it("formats waits", () => {
    expect(formatWait(null)).toBeNull();
    expect(formatWait(-5)).toBeNull();
    expect(formatWait(30)).toBe("under a minute");
    expect(formatWait(60)).toBe("1 minute");
    expect(formatWait(45 * 60)).toBe("45 minutes");
    expect(formatWait(3600)).toBe("1 hour");
    expect(formatWait(5.25 * 3600)).toBe("5.3 hours");
    expect(formatWait(30 * 3600)).toBe("30 hours");
    expect(formatWait(2.5 * 86_400)).toBe("2.5 days");
    expect(formatWait(12 * 86_400)).toBe("12 days");
  });

  it("computes shares", () => {
    expect(share(1, 0)).toBeNull();
    expect(share(1, 3)).toBe(33);
    expect(share(3, 3)).toBe(100);
  });

  it("buckets a time into the event's calendar day", () => {
    const late = new Date("2027-01-10T23:30:00Z");
    expect(localDayKey(late, "UTC")).toBe("2027-01-10");
    expect(localDayKey(late, "Asia/Kolkata")).toBe("2027-01-11");
    expect(localDayKey(new Date("2027-03-14T07:30:00Z"), "America/New_York")).toBe("2027-03-14");
  });
});
