import { describe, expect, it } from "vitest";
import { isNotAtMainEntryToday, mainEntryDayToday, type MainEntryForNote } from "@/lib/mainEntryNoteRules";

const day = (start: string, end: string, extra: Partial<MainEntryForNote> = {}): MainEntryForNote => ({
  startDateTime: start,
  endDateTime: end,
  timezone: "Asia/Kolkata",
  dailyCheckIn: false,
  rsvp: null,
  ...extra,
});

const TZ = "Asia/Kolkata";
// 11:00 on 10 May in Kolkata.
const NOW = new Date("2031-05-10T05:30:00Z");

describe("mainEntryDayToday", () => {
  it("uses the calendar date in the group's time zone", () => {
    // 09:00–18:00 local on 10 May.
    const today = day("2031-05-10T03:30:00Z", "2031-05-10T12:30:00Z");
    expect(mainEntryDayToday(today, TZ, NOW)).toBe("2031-05-10");
    // 23:30 UTC on 9 May is already 05:00 on 10 May in Kolkata.
    expect(mainEntryDayToday(today, TZ, new Date("2031-05-09T23:30:00Z"))).toBe("2031-05-10");
    // The same instant read in UTC would be the 9th: the group's zone decides.
    expect(mainEntryDayToday(today, "UTC", new Date("2031-05-09T23:30:00Z"))).toBeNull();
  });

  it("is null on other dates and counts every date of a multi-day main entry", () => {
    const tomorrow = day("2031-05-11T03:30:00Z", "2031-05-11T12:30:00Z");
    expect(mainEntryDayToday(tomorrow, TZ, NOW)).toBeNull();
    const weekend = day("2031-05-09T03:30:00Z", "2031-05-11T12:30:00Z");
    expect(mainEntryDayToday(weekend, TZ, NOW)).toBe("2031-05-10");
    // An end at local midnight doesn't add the next date.
    const toMidnight = day("2031-05-09T03:30:00Z", "2031-05-09T18:30:00Z");
    expect(mainEntryDayToday(toMidnight, TZ, NOW)).toBeNull();
  });

  it("uses the operating day for a main entry with per-day check-in", () => {
    const daily = day("2031-05-09T03:30:00Z", "2031-05-11T12:30:00Z", { dailyCheckIn: true, checkInDayStartMinute: 240 });
    expect(mainEntryDayToday(daily, TZ, NOW)).toBe("2031-05-10");
    // 02:00 local on the 10th still belongs to the 9th's operating day.
    expect(mainEntryDayToday(daily, TZ, new Date("2031-05-09T20:30:00Z"))).toBe("2031-05-09");
    // After the last day it doesn't run.
    expect(mainEntryDayToday(daily, TZ, new Date("2031-05-12T05:30:00Z"))).toBeNull();
  });
});

describe("isNotAtMainEntryToday", () => {
  const today = (rsvp: MainEntryForNote["rsvp"], extra: Partial<MainEntryForNote> = {}) => day("2031-05-10T03:30:00Z", "2031-05-10T12:30:00Z", { rsvp, ...extra });

  it("never shows the note without a main entry today", () => {
    expect(isNotAtMainEntryToday([], TZ, NOW)).toBe(false);
    expect(isNotAtMainEntryToday([day("2031-05-11T03:30:00Z", "2031-05-11T12:30:00Z")], TZ, NOW)).toBe(false);
  });

  it("shows it when the pass isn't registered or hasn't checked in", () => {
    expect(isNotAtMainEntryToday([today(null)], TZ, NOW)).toBe(true);
    expect(isNotAtMainEntryToday([today({ checkedInAt: null, dayCheckIns: [] })], TZ, NOW)).toBe(true);
  });

  it("hides it once the pass checked in at any main entry running today", () => {
    expect(isNotAtMainEntryToday([today({ checkedInAt: "2031-05-10T04:00:00Z", dayCheckIns: [] })], TZ, NOW)).toBe(false);
    const gateA = today(null);
    const gateB = today({ checkedInAt: "2031-05-10T04:00:00Z", dayCheckIns: [] });
    expect(isNotAtMainEntryToday([gateA, gateB], TZ, NOW)).toBe(false);
    // A check-in at a main entry on another date doesn't count.
    const yesterday = day("2031-05-09T03:30:00Z", "2031-05-09T12:30:00Z", { rsvp: { checkedInAt: "2031-05-09T04:00:00Z", dayCheckIns: [] } });
    expect(isNotAtMainEntryToday([yesterday, gateA], TZ, NOW)).toBe(true);
  });

  it("counts only today's day check-in for a per-day main entry", () => {
    const daily = (dayCheckIns: string[]) =>
      day("2031-05-09T03:30:00Z", "2031-05-11T12:30:00Z", { dailyCheckIn: true, rsvp: { checkedInAt: dayCheckIns.length ? "2031-05-09T04:00:00Z" : null, dayCheckIns } });
    expect(isNotAtMainEntryToday([daily(["2031-05-09"])], TZ, NOW)).toBe(true);
    expect(isNotAtMainEntryToday([daily(["2031-05-09", "2031-05-10"])], TZ, NOW)).toBe(false);
  });
});
