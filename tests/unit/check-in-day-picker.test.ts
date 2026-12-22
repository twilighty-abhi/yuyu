import { describe, expect, it } from "vitest";
import { checkInDayHeading, checkInDayStorageKey, checkInDayToStore, dayStartOptions, deskUrlForDay, rememberedCheckInDay } from "@/lib/checkInDayPicker";
import { checkInByTokenSchema, checkInDayInputSchema, undoCheckInSchema } from "@/lib/validators";
import { createCheckInListSchema, perDayListName } from "@/lib/checkInLists";

const days = [
  { date: "2035-03-06", number: 1, label: "Day 1 · Tue 6 Mar" },
  { date: "2035-03-07", number: 2, label: "Day 2 · Wed 7 Mar" },
];

describe("check-in desk day picker", () => {
  it("remembers only a day the event still has, and only on the operating day it was chosen", () => {
    expect(checkInDayStorageKey("evt_1")).toBe("yuyu.checkInDay.evt_1");
    const stored = checkInDayToStore("2035-03-07", "2035-03-06")!;
    expect(rememberedCheckInDay(stored, days, "2035-03-06")).toEqual(days[1]);
    // The next morning the choice has lapsed: the desk goes back to today.
    expect(rememberedCheckInDay(stored, days, "2035-03-07")).toBeNull();
    expect(rememberedCheckInDay(checkInDayToStore("2035-03-09", "2035-03-06"), days, "2035-03-06")).toBeNull();
    expect(rememberedCheckInDay(null, days, "2035-03-06")).toBeNull();
    // Values stored before choices lapsed (a bare date) or garbage are ignored.
    expect(rememberedCheckInDay("2035-03-07", days, "2035-03-06")).toBeNull();
    expect(rememberedCheckInDay("{not json", days, "2035-03-06")).toBeNull();
  });

  it("stores nothing when the chosen day is today", () => {
    expect(checkInDayToStore("2035-03-06", "2035-03-06")).toBeNull();
    expect(JSON.parse(checkInDayToStore("2035-03-06", "2035-03-07")!)).toEqual({ date: "2035-03-06", chosenOn: "2035-03-07" });
  });

  it("labels today and keeps other query parameters", () => {
    expect(checkInDayHeading(days[0]!, "2035-03-06")).toBe("Today · Day 1 · Tue 6 Mar");
    expect(checkInDayHeading(days[1]!, "2035-03-06")).toBe("Day 2 · Wed 7 Mar");
    expect(deskUrlForDay("?list=abc", "2035-03-07")).toBe("?list=abc&day=2035-03-07");
    expect(deskUrlForDay("?day=2035-03-06", "2035-03-07")).toBe("?day=2035-03-07");
  });

  it("offers day starts from 00:00 to 12:00 every half hour", () => {
    const options = dayStartOptions();
    expect(options[0]).toEqual({ minute: 0, label: "00:00" });
    expect(options.at(-1)).toEqual({ minute: 720, label: "12:00" });
    expect(options.find((option) => option.minute === 240)?.label).toBe("04:00");
  });
});

describe("check-in day inputs", () => {
  it("accepts a YYYY-MM-DD day, null or nothing", () => {
    expect(checkInDayInputSchema.safeParse("2035-03-07").success).toBe(true);
    expect(checkInDayInputSchema.safeParse(null).success).toBe(true);
    expect(checkInDayInputSchema.safeParse(undefined).success).toBe(true);
    expect(checkInDayInputSchema.safeParse("7 March").success).toBe(false);
    const base = { organisationSlug: "org", eventId: "evt", rawInput: "token" };
    expect(checkInByTokenSchema.safeParse({ ...base, day: "2035-03-07" }).success).toBe(true);
    expect(checkInByTokenSchema.safeParse({ ...base, day: "tomorrow" }).success).toBe(false);
    expect(undoCheckInSchema.safeParse({ organisationSlug: "org", eventId: "evt", rsvpId: "r", day: "2035-03-07" }).success).toBe(true);
  });

  it("names per-day lists within the length limit", () => {
    expect(perDayListName("Lunch", 2)).toBe("Lunch · Day 2");
    const long = perDayListName("x".repeat(80), 12);
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith(" · Day 12")).toBe(true);
    expect(createCheckInListSchema.safeParse({ organisationSlug: "org", eventId: "evt", name: "Lunch", eachDay: true }).success).toBe(true);
  });
});
