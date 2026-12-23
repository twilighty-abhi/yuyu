import { describe, expect, it } from "vitest";
import { eventRelativeDay } from "@/lib/eventRelativeDay";
import { formatRelativeDay } from "@/lib/format/datetime";

// Tue 22 Dec 09:00 to Thu 24 Dec 18:00 in Kolkata (UTC+5:30), days starting at 04:00.
const threeDays = {
  startDateTime: new Date("2026-12-22T03:30:00Z"),
  endDateTime: new Date("2026-12-24T12:30:00Z"),
  timezone: "Asia/Kolkata",
  checkInDayStartMinute: 240,
};

describe("event header relative day", () => {
  it("reads Today on Day 2 of a running multi-day event, where the start date alone said Yesterday", () => {
    const day2Morning = new Date("2026-12-23T04:30:00Z"); // Wed 23 Dec 10:00 IST
    expect(formatRelativeDay(threeDays.startDateTime, threeDays.timezone, day2Morning)).toBe("Yesterday");
    expect(eventRelativeDay(threeDays, day2Morning)).toBe("Today · Day 2 of 3");
  });

  it("names the operating day from the event's day-start minute around midnight", () => {
    expect(eventRelativeDay(threeDays, new Date("2026-12-22T04:30:00Z"))).toBe("Today · Day 1 of 3"); // Tue 10:00
    // Wed 02:30 is before the 04:00 day start: still the night of Day 1.
    expect(eventRelativeDay(threeDays, new Date("2026-12-22T21:00:00Z"))).toBe("Today · Day 1 of 3");
    // Wed 04:00 exactly starts Day 2.
    expect(eventRelativeDay(threeDays, new Date("2026-12-22T22:30:00Z"))).toBe("Today · Day 2 of 3");
    // With days starting at midnight, Wed 00:10 is already Day 2.
    expect(eventRelativeDay({ ...threeDays, checkInDayStartMinute: 0 }, new Date("2026-12-22T18:40:00Z"))).toBe("Today · Day 2 of 3");
  });

  it("uses the 04:00 default when the event has no day-start minute", () => {
    expect(eventRelativeDay({ ...threeDays, checkInDayStartMinute: null }, new Date("2026-12-22T21:00:00Z"))).toBe("Today · Day 1 of 3");
  });

  it("counts calendar days to the start before the event", () => {
    expect(eventRelativeDay(threeDays, new Date("2026-12-21T04:30:00Z"))).toBe("Tomorrow"); // Mon 10:00
    // Tue 02:00 is still Monday's operating day, but the event starts later the same date.
    expect(eventRelativeDay(threeDays, new Date("2026-12-21T20:30:00Z"))).toBe("Today");
    expect(eventRelativeDay(threeDays, new Date("2026-12-17T04:30:00Z"))).toBe("In 5 days");
  });

  it("counts calendar days since the end after the event", () => {
    // Fri 02:00 is still the night of the last day.
    expect(eventRelativeDay(threeDays, new Date("2026-12-24T20:30:00Z"))).toBe("Today · Day 3 of 3");
    expect(eventRelativeDay(threeDays, new Date("2026-12-25T04:30:00Z"))).toBe("Yesterday"); // Fri 10:00
    expect(eventRelativeDay(threeDays, new Date("2026-12-27T04:30:00Z"))).toBe("3 days ago");
  });

  it("works in the event's time zone, not the server's or UTC", () => {
    // Tue 22 Dec 09:00 to Wed 23 Dec 17:00 in Los Angeles (UTC-8).
    const la = { startDateTime: new Date("2026-12-22T17:00:00Z"), endDateTime: new Date("2026-12-24T01:00:00Z"), timezone: "America/Los_Angeles", checkInDayStartMinute: 240 };
    // Thu 24 Dec 00:30 UTC is Wed 23 Dec 16:30 in Los Angeles: Day 2.
    expect(eventRelativeDay(la, new Date("2026-12-24T00:30:00Z"))).toBe("Today · Day 2 of 2");
    // Thu 24 Dec 13:00 UTC is Thu 05:00 in Los Angeles: the day after.
    expect(eventRelativeDay(la, new Date("2026-12-24T13:00:00Z"))).toBe("Yesterday");
  });

  it("keeps single-day events and events ending at midnight on their own day", () => {
    const evening = { startDateTime: new Date("2026-12-22T12:30:00Z"), endDateTime: new Date("2026-12-22T18:30:00Z"), timezone: "Asia/Kolkata", checkInDayStartMinute: 0 };
    expect(eventRelativeDay(evening, new Date("2026-12-22T13:00:00Z"))).toBe("Today");
    // Ends at 00:00 on Wed: the event was Tuesday's.
    expect(eventRelativeDay(evening, new Date("2026-12-23T04:30:00Z"))).toBe("Yesterday");
  });

  it("falls back to the start date when the end is unknown", () => {
    const startOnly = { startDateTime: threeDays.startDateTime, timezone: threeDays.timezone };
    expect(eventRelativeDay(startOnly, new Date("2026-12-23T04:30:00Z"))).toBe("Yesterday");
  });
});
