import { describe, expect, it } from "vitest";
import {
  MAX_CHECK_IN_DAYS,
  addCheckInDays,
  checkInDayForInstant,
  checkInDayFromDbDate,
  checkInDayLabel,
  checkInDayToDbDate,
  currentCheckInDay,
  dailyCheckInIneligibility,
  eventCheckInDays,
  eventDayCount,
  isCheckInDayDate,
  isDailyCheckInEligible,
  operatingDayOf,
  resolveCheckInDay,
} from "@/lib/checkInDays";

const twoDays = {
  startDateTime: new Date("2027-03-06T04:00:00Z"), // 09:30 in Kolkata
  endDateTime: new Date("2027-03-07T12:30:00Z"), // 18:00 in Kolkata
  timezone: "Asia/Kolkata",
  checkInDayStartMinute: 240,
};

describe("operating days", () => {
  it("uses the event's local date and the day-start minute", () => {
    // 02:30 local is before the 04:00 day start, so it belongs to the evening before.
    expect(operatingDayOf(new Date("2027-03-06T21:00:00Z"), "Asia/Kolkata", 240)).toBe("2027-03-06");
    expect(operatingDayOf(new Date("2027-03-06T23:00:00Z"), "Asia/Kolkata", 240)).toBe("2027-03-07");
    expect(operatingDayOf(new Date("2027-03-06T21:00:00Z"), "Asia/Kolkata", 0)).toBe("2027-03-07");
  });

  it("is safe across clock changes", () => {
    // Europe/London springs forward on 2027-03-28; a day still runs 04:00 to 04:00 local.
    expect(operatingDayOf(new Date("2027-03-28T02:30:00Z"), "Europe/London", 240)).toBe("2027-03-27"); // 03:30 BST
    expect(operatingDayOf(new Date("2027-03-28T03:00:00Z"), "Europe/London", 240)).toBe("2027-03-28"); // 04:00 BST
    // Clocks fall back on 2027-10-31: 03:30 GMT is still before the 04:00 day start.
    expect(operatingDayOf(new Date("2027-10-31T03:30:00Z"), "Europe/London", 240)).toBe("2027-10-30");
    expect(operatingDayOf(new Date("2027-10-31T04:00:00Z"), "Europe/London", 240)).toBe("2027-10-31");
  });

  it("falls back to UTC for an invalid time zone", () => {
    expect(operatingDayOf(new Date("2027-03-06T05:00:00Z"), "Not/AZone", 240)).toBe("2027-03-06");
  });

  it("does calendar arithmetic on dates", () => {
    expect(addCheckInDays("2027-02-28", 1)).toBe("2027-03-01");
    expect(addCheckInDays("2027-01-01", -1)).toBe("2026-12-31");
    expect(isCheckInDayDate("2027-02-29")).toBe(false);
    expect(isCheckInDayDate("2028-02-29")).toBe(true);
    expect(isCheckInDayDate("2027-3-6")).toBe(false);
    expect(checkInDayFromDbDate(checkInDayToDbDate("2027-03-06"))).toBe("2027-03-06");
  });
});

describe("event days", () => {
  it("lists each day with a number and label", () => {
    expect(eventCheckInDays(twoDays)).toEqual([
      { date: "2027-03-06", number: 1, label: "Day 1 · Sat 6 Mar" },
      { date: "2027-03-07", number: 2, label: "Day 2 · Sun 7 Mar" },
    ]);
    expect(checkInDayLabel(3, "2027-03-08")).toBe("Day 3 · Mon 8 Mar");
  });

  it("keeps an evening that crosses midnight on one day", () => {
    const lateNight = { startDateTime: new Date("2027-03-06T12:30:00Z"), endDateTime: new Date("2027-03-06T20:30:00Z"), timezone: "Asia/Kolkata", checkInDayStartMinute: 240 };
    // 18:00 to 02:00 local.
    expect(eventDayCount(lateNight)).toBe(1);
    expect(isDailyCheckInEligible(lateNight)).toBe(false);
    expect(dailyCheckInIneligibility(lateNight)).toBe("The event runs on one day.");
    // With the day starting at midnight the same event spans two dates.
    expect(eventDayCount({ ...lateNight, checkInDayStartMinute: 0 })).toBe(2);
  });

  it("caps long events and refuses them", () => {
    const long = { startDateTime: new Date("2027-01-01T10:00:00Z"), endDateTime: new Date("2027-03-01T10:00:00Z"), timezone: "UTC" };
    expect(eventCheckInDays(long)).toHaveLength(MAX_CHECK_IN_DAYS);
    expect(isDailyCheckInEligible(long)).toBe(false);
    expect(dailyCheckInIneligibility(long)).toMatch(/more than 31 days/);
    expect(isDailyCheckInEligible(twoDays)).toBe(true);
    expect(dailyCheckInIneligibility(twoDays)).toBeNull();
  });

  it("ends a day just before the end instant", () => {
    // Ends exactly at the next day's start (04:00 local): still one day.
    const exact = { startDateTime: new Date("2027-03-06T04:30:00Z"), endDateTime: new Date("2027-03-06T22:30:00Z"), timezone: "Asia/Kolkata", checkInDayStartMinute: 240 };
    expect(eventDayCount(exact)).toBe(1);
  });
});

describe("current day", () => {
  it("clamps before and after the event", () => {
    expect(currentCheckInDay(twoDays, new Date("2027-03-01T10:00:00Z")).number).toBe(1);
    expect(currentCheckInDay(twoDays, new Date("2027-03-07T08:00:00Z")).number).toBe(2);
    expect(currentCheckInDay(twoDays, new Date("2027-03-20T08:00:00Z")).number).toBe(2);
    expect(checkInDayForInstant(twoDays, "2027-03-06T10:00:00Z").date).toBe("2027-03-06");
  });

  it("resolves a requested day only for daily events", () => {
    const now = new Date("2027-03-07T08:00:00Z");
    expect(resolveCheckInDay({ ...twoDays, dailyCheckIn: false }, "2027-03-06", now)).toEqual({ ok: true, day: null });
    expect(resolveCheckInDay({ ...twoDays, dailyCheckIn: true }, undefined, now)).toMatchObject({ ok: true, day: { number: 2 } });
    expect(resolveCheckInDay({ ...twoDays, dailyCheckIn: true }, "2027-03-06", now)).toMatchObject({ ok: true, day: { number: 1 } });
    expect(resolveCheckInDay({ ...twoDays, dailyCheckIn: true }, "2027-03-09", now)).toEqual({ ok: false, error: "Pick a day of this event." });
    expect(resolveCheckInDay({ ...twoDays, dailyCheckIn: true }, "yesterday", now)).toEqual({ ok: false, error: "Pick a day of this event." });
  });
});

describe("Day 1 is the local date the event starts", () => {
  it("has no phantom previous day when the day start is after the event's start time", () => {
    // 09:00–17:00 Kolkata on Sat 6 Mar 2027, days starting at 10:00.
    const oneDay = {
      startDateTime: new Date("2027-03-06T03:30:00Z"),
      endDateTime: new Date("2027-03-06T11:30:00Z"),
      timezone: "Asia/Kolkata",
      checkInDayStartMinute: 600,
    };
    expect(eventCheckInDays(oneDay).map((day) => day.date)).toEqual(["2027-03-06"]);
    expect(isDailyCheckInEligible(oneDay)).toBe(false);
    expect(dailyCheckInIneligibility(oneDay)).toBe("The event runs on one day.");
    // A scan at 09:30, before the 10:00 day start, clamps to Day 1.
    expect(checkInDayForInstant(oneDay, new Date("2027-03-06T04:00:00Z")).date).toBe("2027-03-06");
  });

  it("starts at 02:00 on its own date with the 04:00 default", () => {
    const night = {
      startDateTime: new Date("2027-03-05T20:30:00Z"), // 02:00 Sat 6 Mar Kolkata
      endDateTime: new Date("2027-03-07T12:30:00Z"), // 18:00 Sun 7 Mar
      timezone: "Asia/Kolkata",
      checkInDayStartMinute: 240,
    };
    expect(eventCheckInDays(night).map((day) => day.label)).toEqual(["Day 1 · Sat 6 Mar", "Day 2 · Sun 7 Mar"]);
    // 03:00 on 6 Mar is still before the day start but counts for Day 1.
    expect(checkInDayForInstant(night, new Date("2027-03-05T21:30:00Z")).number).toBe(1);
  });
});
