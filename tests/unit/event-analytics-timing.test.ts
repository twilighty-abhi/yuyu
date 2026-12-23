import { describe, expect, it } from "vitest";
import {
  forecastFill,
  heatLevel,
  heatmapSentence,
  hourLabel,
  hourRangeLabel,
  leadDaysLabel,
  leadTimeBuckets,
  perDayLabel,
  signupHeatmap,
} from "@/components/event-dashboard/analytics/timing";
import {
  arrivalWindows,
  arrivalWindowsFromQuarters,
  attendanceReplyRate,
  busiestDay,
  busiestDayFromDays,
  dayCountsFromDates,
  dayIndexFromIso,
  formatDurationMinutes,
  quarterCountsFromTimes,
  signupsLastWeek,
  signupsLastWeekFromDays,
  signupTimeline,
  signupTimelineFromDays,
} from "@/components/event-dashboard/analytics/metrics";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("signupHeatmap", () => {
  it("fills the 7 × 24 grid, finds the busiest hour, day and hour of day", () => {
    const heatmap = signupHeatmap([
      { weekday: 2, hour: 19, count: 5 },
      { weekday: 2, hour: 20, count: 2 },
      { weekday: 6, hour: 10, count: 4 },
      { weekday: 7, hour: 19, count: 4 },
    ])!;
    expect(heatmap.cells).toHaveLength(7);
    expect(heatmap.cells.every((row) => row.length === 24)).toBe(true);
    expect(heatmap.cells[1]![19]).toBe(5);
    expect(heatmap.total).toBe(15);
    expect(heatmap.max).toBe(5);
    expect(heatmap.peak).toEqual({ weekday: 1, hour: 19, count: 5 });
    expect(heatmap.topWeekday).toEqual({ weekday: 1, count: 7 });
    expect(heatmap.topHour).toEqual({ hour: 19, count: 9 });
    expect(heatmapSentence(heatmap)).toBe("The busiest hour was Tuesday 7 PM to 8 PM with 5 sign-ups.");
  });

  it("is null without sign-ups and ignores rows outside the grid", () => {
    expect(signupHeatmap([])).toBeNull();
    expect(signupHeatmap([{ weekday: 0, hour: 3, count: 4 }, { weekday: 3, hour: 24, count: 1 }, { weekday: 3, hour: 2, count: 0 }])).toBeNull();
  });

  it("breaks ties towards the earliest slot", () => {
    const heatmap = signupHeatmap([
      { weekday: 5, hour: 9, count: 3 },
      { weekday: 1, hour: 22, count: 3 },
    ])!;
    expect(heatmap.peak).toEqual({ weekday: 0, hour: 22, count: 3 });
    expect(heatmap.topHour).toEqual({ hour: 9, count: 3 });
  });

  it("steps colour from empty to the busiest cell", () => {
    expect(heatLevel(0, 10)).toBe(0);
    expect(heatLevel(1, 10)).toBe(1);
    expect(heatLevel(5, 10)).toBe(2);
    expect(heatLevel(7, 10)).toBe(3);
    expect(heatLevel(10, 10)).toBe(4);
    expect(heatLevel(3, 0)).toBe(0);
  });

  it("labels hours on the dashboard's 12-hour clock", () => {
    expect(hourLabel(0)).toBe("12 AM");
    expect(hourLabel(9)).toBe("9 AM");
    expect(hourLabel(12)).toBe("12 PM");
    expect(hourLabel(23)).toBe("11 PM");
    expect(hourRangeLabel(23)).toBe("11 PM – 12 AM");
  });
});

describe("leadTimeBuckets", () => {
  it("puts whole days before the start into six buckets with turnout per bucket", () => {
    const result = leadTimeBuckets([
      { day: 0, count: 4, going: 4, checkedIn: 1 },
      { day: 2, count: 2, going: 2, checkedIn: 2 },
      { day: 3, count: 1, going: 0, checkedIn: 0 },
      { day: 14, count: 1, going: 1, checkedIn: 1 },
      { day: 15, count: 1, going: 1, checkedIn: 0 },
      { day: 31, count: 1, going: 1, checkedIn: 1 },
    ])!;
    expect(result.total).toBe(10);
    expect(result.buckets.map((bucket) => [bucket.key, bucket.count])).toEqual([
      ["under-1", 4],
      ["1-2", 2],
      ["3-7", 1],
      ["8-14", 1],
      ["15-30", 1],
      ["31+", 1],
    ]);
    expect(result.buckets[0]).toMatchObject({ share: 0.4, turnout: 25 });
    expect(result.buckets[2]!.turnout).toBeNull();
  });

  it("is null without sign-ups", () => {
    expect(leadTimeBuckets([])).toBeNull();
  });

  it("reads the median in plain words", () => {
    expect(leadDaysLabel(0.4)).toBe("less than a day");
    expect(leadDaysLabel(1)).toBe("1 day");
    expect(leadDaysLabel(3.46)).toBe("3.5 days");
    expect(leadDaysLabel(12.6)).toBe("13 days");
  });
});

describe("forecastFill", () => {
  const now = new Date("2027-03-01T12:00:00Z");
  const start = new Date(now.getTime() + 20 * DAY);
  const base = { placesTaken: 40, capacity: 100, lastWeek: 21, activeDays: 5, start, now };

  it("estimates when the event fills at the last week's pace", () => {
    // 60 places left at 3 a day takes 20 days: not before the start, so it projects a full house by then.
    expect(forecastFill(base)).toEqual({ kind: "projected", projected: 100, capacity: 100, perDay: 3 });
    expect(forecastFill({ ...base, lastWeek: 28 })).toMatchObject({ kind: "full-by", perDay: 4 });
    const full = forecastFill({ ...base, lastWeek: 28 }) as { date: Date };
    expect(full.date.getTime()).toBe(now.getTime() + 15 * DAY);
  });

  it("projects the places taken by the start when it will not fill", () => {
    expect(forecastFill({ ...base, lastWeek: 7 })).toEqual({ kind: "projected", projected: 60, capacity: 100, perDay: 1 });
    expect(forecastFill({ ...base, capacity: null, lastWeek: 7 })).toEqual({ kind: "projected", projected: 60, capacity: null, perDay: 1 });
  });

  it("stays quiet when thin, already full or after the start", () => {
    expect(forecastFill({ ...base, placesTaken: 9 })).toBeNull();
    expect(forecastFill({ ...base, activeDays: 2 })).toBeNull();
    expect(forecastFill({ ...base, lastWeek: 0 })).toBeNull();
    expect(forecastFill({ ...base, placesTaken: 100 })).toBeNull();
    expect(forecastFill({ ...base, now: start })).toBeNull();
  });

  it("says the pace in words", () => {
    expect(perDayLabel(1.714)).toBe("about 1.7 a day");
    expect(perDayLabel(3)).toBe("about 3 a day");
    expect(perDayLabel(12.4)).toBe("about 12 a day");
  });
});

describe("bucketed timelines match the raw-date helpers", () => {
  // A week across the end of US daylight saving time (1 Nov 2026), plus late-evening sign-ups that fall on the next local day elsewhere.
  const zone = "America/New_York";
  const dates = [
    "2026-10-28T03:30:00Z",
    "2026-10-30T23:59:00Z",
    "2026-10-31T04:10:00Z",
    "2026-11-01T05:30:00Z",
    "2026-11-01T06:30:00Z",
    "2026-11-01T16:00:00Z",
    "2026-11-02T04:59:00Z",
    "2026-11-02T05:01:00Z",
    "2026-11-04T12:00:00Z",
  ].map((value) => new Date(value));
  const until = new Date("2026-11-05T02:00:00Z");

  it("gives the same timeline, last 7 days and busiest day", () => {
    for (const timeZone of [zone, "Europe/London", "Asia/Kolkata", "UTC"]) {
      const days = dayCountsFromDates(dates, timeZone);
      expect(signupTimelineFromDays(days, until, timeZone)).toEqual(signupTimeline(dates, until, timeZone));
      expect(signupsLastWeekFromDays(days, until, timeZone)).toBe(signupsLastWeek(dates, until, timeZone));
      expect(busiestDayFromDays(days, timeZone)).toEqual(busiestDay(dates, timeZone));
    }
  });

  it("counts by local day across the clock change", () => {
    const days = dayCountsFromDates(dates, zone);
    const byIso = new Map(days.map((entry) => [new Date(entry.day * DAY).toISOString().slice(0, 10), entry.count]));
    // 2026-11-01T05:30Z is 1:30 EDT and 06:30Z is 1:30 EST: both on 1 November.
    expect(byIso.get("2026-11-01")).toBe(4);
    expect(byIso.get("2026-10-31")).toBe(1);
    expect(dayIndexFromIso("2026-11-01")).toBe(Date.UTC(2026, 10, 1) / DAY);
  });

  it("ignores day rows after the cut-off", () => {
    const days = dayCountsFromDates(dates, "UTC");
    const early = new Date("2026-10-31T00:00:00Z");
    // Rows are already cut at the instant by the database; a whole later day is dropped.
    expect(signupTimelineFromDays(days, early, "UTC")!.total).toBe(3);
  });

  it("builds the same arrival windows from quarter-hour counts", () => {
    const times = [0, 3, 14, 15, 44, 61, 200, 205].map((minutes) => new Date(Date.UTC(2026, 10, 1, 5, 7) + minutes * 60_000));
    for (const timeZone of [zone, "Asia/Kolkata"]) {
      expect(arrivalWindowsFromQuarters(quarterCountsFromTimes(times), timeZone)).toEqual(arrivalWindows(times, timeZone));
    }
    const long = Array.from({ length: 40 }, (_, index) => new Date(Date.UTC(2026, 10, 1) + index * 37 * 60_000));
    expect(arrivalWindowsFromQuarters(quarterCountsFromTimes(long), zone)).toEqual(arrivalWindows(long, zone));
    expect(arrivalWindowsFromQuarters([], zone)).toBeNull();
  });
});

describe("attendance reply depth", () => {
  it("computes the reply rate over everyone asked", () => {
    expect(attendanceReplyRate({ coming: 30, notComing: 10, noReply: 10 })).toBe(80);
    expect(attendanceReplyRate({ coming: 0, notComing: 0, noReply: 0 })).toBeNull();
  });

  it("formats a median reply time", () => {
    expect(formatDurationMinutes(0.2)).toBe("under a minute");
    expect(formatDurationMinutes(45)).toBe("45 min");
    expect(formatDurationMinutes(90)).toBe("1.5 h");
    expect(formatDurationMinutes(60 * 30)).toBe("30 h");
    expect(formatDurationMinutes(60 * 24 * 3)).toBe("3 days");
  });
});
