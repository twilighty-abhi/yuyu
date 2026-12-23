import { describe, expect, it } from "vitest";
import { buildRecurrenceIcs, materializeInstances } from "@/lib/recurrence";
import { zonedDatetimeLocalValue, zonedInputToIso } from "@/lib/timeZone";

function localTimes(timeZone: string, anchorLocal: string, rule: string, until = "2027-12-31T00:00:00Z") {
  const anchor = new Date(zonedInputToIso(anchorLocal, timeZone)!);
  const windows = materializeInstances(buildRecurrenceIcs(anchor, rule), 2 * 60 * 60_000, {
    from: new Date("2027-01-01T00:00:00Z"),
    until: new Date(until),
    timeZone,
  });
  return windows.map((w) => zonedDatetimeLocalValue(w.startDateTime, timeZone));
}

describe("series occurrences keep the organiser's wall-clock time across daylight saving", () => {
  it("a weekly 18:00 Europe/London meetup created in winter stays at 18:00 in summer", () => {
    const times = localTimes("Europe/London", "2027-01-05T18:00", "FREQ=WEEKLY;COUNT=30");
    expect(times).toHaveLength(30);
    expect(new Set(times.map((t) => t.slice(11)))).toEqual(new Set(["18:00"]));
    // Still every Tuesday.
    expect(times.find((t) => t.startsWith("2027-04"))).toBe("2027-04-06T18:00");
  });

  it("a weekly 10:00 America/New_York class stays at 10:00 after the March change", () => {
    const times = localTimes("America/New_York", "2027-02-01T10:00", "FREQ=WEEKLY;COUNT=10");
    expect(new Set(times.map((t) => t.slice(11)))).toEqual(new Set(["10:00"]));
  });

  it("an autumn series keeps its time after clocks go back", () => {
    const times = localTimes("Europe/London", "2027-10-12T19:30", "FREQ=WEEKLY;COUNT=6");
    expect(new Set(times.map((t) => t.slice(11)))).toEqual(new Set(["19:30"]));
  });

  it("a zone without daylight saving is unchanged (Asia/Kolkata control)", () => {
    const times = localTimes("Asia/Kolkata", "2027-01-05T18:00", "FREQ=WEEKLY;COUNT=30");
    expect(new Set(times.map((t) => t.slice(11)))).toEqual(new Set(["18:00"]));
  });

  it("an occurrence in the spring-forward gap moves forward by the gap", () => {
    // 28 March 2027: London clocks jump from 01:00 to 02:00, so 01:30 doesn't exist that day.
    const times = localTimes("Europe/London", "2027-03-21T01:30", "FREQ=WEEKLY;COUNT=3");
    expect(times).toEqual(["2027-03-21T01:30", "2027-03-28T02:30", "2027-04-04T01:30"]);
  });

  it("applies UNTIL as an instant", () => {
    const times = localTimes("America/New_York", "2027-03-01T10:00", "FREQ=WEEKLY;UNTIL=20270322T140000Z");
    // 22 March 10:00 EDT is 14:00 UTC: the last occurrence is included.
    expect(times).toEqual(["2027-03-01T10:00", "2027-03-08T10:00", "2027-03-15T10:00", "2027-03-22T10:00"]);
  });

  it("does not depend on the host time zone", () => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = "Pacific/Auckland";
      const times = localTimes("Europe/London", "2027-01-05T18:00", "FREQ=WEEKLY;COUNT=30");
      expect(new Set(times.map((t) => t.slice(11)))).toEqual(new Set(["18:00"]));
    } finally {
      process.env.TZ = previous;
    }
  });
});
