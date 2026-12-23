import { describe, expect, it } from "vitest";
import {
  compareRateWords,
  compareWords,
  comparisonDayLabel,
  comparisonHeadline,
  daysBeforeStart,
  feedbackRateOf,
  median,
  percentChange,
  poolLabel,
  turnoutOf,
  usualOf,
  type EventBenchmark,
} from "@/components/event-dashboard/analytics/benchmarks";
import { isChoiceSummaryField, responseRateText } from "@/components/event-dashboard/feedback/helpers";

const event = (id: string, values: Partial<EventBenchmark> = {}): EventBenchmark => ({
  id,
  title: `Event ${id}`,
  start: new Date("2026-06-01T18:00:00Z"),
  registrations: 50,
  going: 40,
  checkedIn: 30,
  feedback: 6,
  atDays: { 30: 5, 14: 15, 7: 25, 1: 45, 0: 50 },
  atSamePoint: 25,
  ...values,
});

describe("median", () => {
  it("takes the middle value, or the mean of the middle two", () => {
    expect(median([])).toBeNull();
    expect(median([7])).toBe(7);
    expect(median([9, 1, 5])).toBe(5);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe("usualOf", () => {
  it("needs at least three events", () => {
    expect(usualOf([event("a"), event("b")])).toBeNull();
  });

  it("takes the median of every number, rounded", () => {
    const usual = usualOf([
      event("a", { registrations: 40, going: 30, checkedIn: 15, feedback: 3, atSamePoint: 10 }),
      event("b", { registrations: 60, going: 50, checkedIn: 40, feedback: 20, atSamePoint: 30 }),
      event("c", { registrations: 55, going: 45, checkedIn: 36, feedback: 9, atSamePoint: null, atDays: { 30: null, 14: 10, 7: 20, 1: 40, 0: 55 } }),
    ])!;
    expect(usual).toMatchObject({ events: 3, registrations: 55, going: 45, turnout: 80, feedbackRate: 25, atSamePoint: 20 });
    // Turnouts 50, 80, 80; feedback rates 20, 50, 25.
    expect(usual.atDays).toEqual({ 30: 5, 14: 15, 7: 25, 1: 45, 0: 50 });
  });
});

describe("rates", () => {
  it("leaves turnout out when door overrides pass the going count", () => {
    expect(turnoutOf({ going: 40, checkedIn: 30 })).toBe(75);
    expect(turnoutOf({ going: 10, checkedIn: 12 })).toBeNull();
    expect(turnoutOf({ going: 0, checkedIn: 0 })).toBeNull();
    expect(feedbackRateOf({ checkedIn: 20, feedback: 5 })).toBe(25);
    expect(feedbackRateOf({ checkedIn: 0, feedback: 5 })).toBeNull();
  });
});

describe("comparison wording", () => {
  it("reads changes as ahead, behind or level", () => {
    expect(percentChange(112, 100)).toBe(12);
    expect(percentChange(5, 0)).toBeNull();
    expect(percentChange(null, 10)).toBeNull();
    expect(compareWords(112, 100)).toBe("12% ahead of");
    expect(compareWords(92, 100)).toBe("8% behind");
    expect(compareWords(101, 100)).toBe("level with");
    expect(compareWords(4, 0)).toBeNull();
    expect(compareRateWords(70, 64)).toBe("6 points above");
    expect(compareRateWords(63, 64)).toBe("level with");
    expect(compareRateWords(60, 62)).toBe("2 points below");
    expect(compareRateWords(null, 62)).toBeNull();
  });

  it("labels days and pools", () => {
    expect(comparisonDayLabel(30)).toBe("30 days before");
    expect(comparisonDayLabel(1)).toBe("1 day before");
    expect(comparisonDayLabel(0)).toBe("By the start");
    expect(poolLabel({ kind: "all" })).toBe("your past events");
    expect(poolLabel({ kind: "group" })).toBe("your other events in this group");
    expect(poolLabel({ kind: "tag", tag: "meetup" })).toBe("your events tagged “meetup”");
  });

  it("rounds days before the start up", () => {
    const start = new Date("2026-06-10T18:00:00Z");
    expect(daysBeforeStart(start, new Date("2026-06-03T22:00:00Z"))).toBe(7);
    expect(daysBeforeStart(start, new Date("2026-06-11T00:00:00Z"))).toBe(0);
  });

  it("compares the same point before the start, and totals by the start afterwards", () => {
    const current = event("now", { registrations: 28, atSamePoint: 28, atDays: { 30: 4, 14: 12, 7: null, 1: null, 0: null } });
    const previous = event("prev", { atSamePoint: 25 });
    const usual = usualOf([event("a", { atSamePoint: 28 }), event("b", { atSamePoint: 27 }), event("c", { atSamePoint: 40 })]);
    expect(comparisonHeadline({ current, previous, usual, started: false, daysOut: 9 })).toBe(
      "Registrations are 12% ahead of your last event and level with your usual at this point (9 days before the start).",
    );
    const finished = event("done", { atDays: { 30: 1, 14: 2, 7: 3, 1: 4, 0: 40 } });
    expect(comparisonHeadline({ current: finished, previous, usual: null, started: true, daysOut: 0 })).toBe("Registrations are 20% behind your last event by the start.");
    expect(comparisonHeadline({ current, previous: null, usual: null, started: false, daysOut: 9 })).toBeNull();
  });
});

describe("feedback depth helpers", () => {
  it("summarises choice questions that are not ratings", () => {
    expect(isChoiceSummaryField({ type: "MULTI_SELECT", options: ["Talks", "Food"] })).toBe(true);
    expect(isChoiceSummaryField({ type: "CHECKBOX", options: [] })).toBe(true);
    expect(isChoiceSummaryField({ type: "RADIO", options: ["Newsletter", "A friend"] })).toBe(true);
    expect(isChoiceSummaryField({ type: "RADIO", options: ["Excellent", "Good", "Okay", "Poor"] })).toBe(false);
    expect(isChoiceSummaryField({ type: "SELECT", options: ["1", "2", "3"] })).toBe(false);
    expect(isChoiceSummaryField({ type: "TEXT", options: [] })).toBe(false);
  });

  it("states the response rate against people checked in", () => {
    expect(responseRateText(12, 40)).toBe("Response rate 30%: 12 responses for 40 people checked in.");
    expect(responseRateText(1, 1)).toBe("Response rate 100%: 1 response for 1 person checked in.");
    expect(responseRateText(5, 0)).toBeNull();
    expect(responseRateText(12, 10)).toBe("12 responses for 10 people checked in: the form link reached others too.");
  });
});
