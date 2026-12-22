import { describe, expect, it } from "vitest";
import { effectiveSchedule, liveOccurrence, scheduleForOccurrence } from "@/lib/schedule";
import { zonedDatetimeLocalValue, zonedInputToIso } from "@/lib/timeZone";

const item = (id: string, start: string, end: string, sortOrder: number, delayMinutes = 0, delayInstanceId: string | null = null) => ({
  id, title: id, description: "", startDateTime: new Date(start), endDateTime: new Date(end), sortOrder, delayMinutes, delayInstanceId,
});

describe("effectiveSchedule", () => {
  it("cascades a session delay to later sessions", () => {
    const rows = effectiveSchedule([
      item("one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 15),
      item("two", "2030-01-01T11:00:00Z", "2030-01-01T12:00:00Z", 2, 0),
    ]);
    expect(rows[0]?.effectiveStart.toISOString()).toBe("2030-01-01T10:00:00.000Z");
    expect(rows[1]?.effectiveStart.toISOString()).toBe("2030-01-01T11:15:00.000Z");
  });

  it("lets a break absorb a delay", () => {
    const rows = effectiveSchedule([
      item("one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 15),
      item("two", "2030-01-01T13:00:00Z", "2030-01-01T14:00:00Z", 2, 0),
    ]);
    expect(rows[1]?.effectiveStart.toISOString()).toBe("2030-01-01T13:00:00.000Z");
    expect(rows[1]?.cumulativeDelayMinutes).toBe(0);
  });
});

describe("scheduleForOccurrence", () => {
  const tz = "Europe/London";
  const at = (local: string) => new Date(zonedInputToIso(local, tz)!);
  // Weekly on Tuesdays at 18:00 London time, across the March change to summer time.
  const occurrences = [
    { id: "jan", startDateTime: at("2027-01-05T18:00") },
    { id: "feb", startDateTime: at("2027-02-02T18:00") },
    { id: "apr", startDateTime: at("2027-04-06T18:00") },
  ];
  const starts = occurrences.map((o) => o.startDateTime);
  // Entered once, for the first date.
  const items = [
    item("welcome", at("2027-01-05T18:00").toISOString(), at("2027-01-05T18:30").toISOString(), 1, 10, "jan"),
    item("talk", at("2027-01-05T18:30").toISOString(), at("2027-01-05T19:30").toISOString(), 2),
  ];

  it("shows the same local times on every date, across daylight saving", () => {
    for (const occurrence of occurrences) {
      const rows = scheduleForOccurrence(items, occurrence, starts, tz);
      const date = zonedDatetimeLocalValue(occurrence.startDateTime, tz).slice(0, 10);
      expect(rows.map((row) => zonedDatetimeLocalValue(row.startDateTime, tz))).toEqual([`${date}T18:00`, `${date}T18:30`]);
      expect(rows.map((row) => zonedDatetimeLocalValue(row.endDateTime, tz))).toEqual([`${date}T18:30`, `${date}T19:30`]);
    }
  });

  it("applies a live delay only on the date it was set for", () => {
    const january = effectiveSchedule(scheduleForOccurrence(items, occurrences[0]!, starts, tz));
    expect(zonedDatetimeLocalValue(january[1]!.effectiveStart, tz)).toBe("2027-01-05T18:40");
    const april = effectiveSchedule(scheduleForOccurrence(items, occurrences[2]!, starts, tz));
    expect(april.map((row) => row.cumulativeDelayMinutes)).toEqual([0, 0]);
    expect(zonedDatetimeLocalValue(april[1]!.effectiveStart, tz)).toBe("2027-04-06T18:30");
  });

  it("anchors items entered on a later date to that date", () => {
    const later = [item("late-entry", at("2027-02-02T19:00").toISOString(), at("2027-02-02T19:15").toISOString(), 1)];
    const rows = scheduleForOccurrence(later, occurrences[2]!, starts, tz);
    expect(zonedDatetimeLocalValue(rows[0]!.startDateTime, tz)).toBe("2027-04-06T19:00");
  });

  it("picks the occurrence in progress, else the next one", () => {
    const now = new Date("2027-02-02T18:30:00Z");
    const rows = occurrences.map((o) => ({ ...o, endDateTime: new Date(o.startDateTime.getTime() + 2 * 3_600_000) }));
    expect(liveOccurrence(rows, now)?.id).toBe("feb");
    expect(liveOccurrence(rows, new Date("2027-02-03T00:00:00Z"))?.id).toBe("apr");
    expect(liveOccurrence(rows, new Date("2028-01-01T00:00:00Z"))).toBeNull();
  });
});
