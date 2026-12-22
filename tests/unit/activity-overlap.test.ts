import { describe, expect, it } from "vitest";
import { activitiesOverlap, findOverlappingActivities, overlapWarningText, type TimedActivity } from "@/lib/activityOverlap";

const at = (id: string, start: string, end: string): TimedActivity => ({ id, title: `Session ${id}`, startDateTime: start, endDateTime: end });

describe("activitiesOverlap", () => {
  it("finds a partial overlap either way round", () => {
    const a = at("a", "2031-05-10T09:00:00Z", "2031-05-10T10:30:00Z");
    const b = at("b", "2031-05-10T10:00:00Z", "2031-05-10T11:00:00Z");
    expect(activitiesOverlap(a, b)).toBe(true);
    expect(activitiesOverlap(b, a)).toBe(true);
  });

  it("treats touching ends as no overlap", () => {
    const a = at("a", "2031-05-10T09:00:00Z", "2031-05-10T10:00:00Z");
    const b = at("b", "2031-05-10T10:00:00Z", "2031-05-10T11:00:00Z");
    expect(activitiesOverlap(a, b)).toBe(false);
    expect(activitiesOverlap(b, a)).toBe(false);
  });

  it("finds containment and identical times", () => {
    const long = at("long", "2031-05-10T09:00:00Z", "2031-05-10T17:00:00Z");
    expect(activitiesOverlap(long, at("in", "2031-05-10T12:00:00Z", "2031-05-10T13:00:00Z"))).toBe(true);
    expect(activitiesOverlap(long, at("same", "2031-05-10T09:00:00Z", "2031-05-10T17:00:00Z"))).toBe(true);
  });

  it("compares instants, so time zone offsets don't matter", () => {
    // 10:00 in Kolkata (04:30Z) to 11:00 (05:30Z) vs 06:00 in Berlin summer time (04:00Z) to 07:00 (05:00Z).
    const india = at("in", "2031-05-10T10:00:00+05:30", "2031-05-10T11:00:00+05:30");
    const berlin = at("de", "2031-05-10T06:00:00+02:00", "2031-05-10T07:00:00+02:00");
    expect(activitiesOverlap(india, berlin)).toBe(true);
    // Same wall-clock times in different zones need not overlap.
    const tokyo = at("jp", "2031-05-10T10:00:00+09:00", "2031-05-10T11:00:00+09:00");
    expect(activitiesOverlap(india, tokyo)).toBe(false);
  });

  it("handles day-long and multi-day activities", () => {
    const allDay = at("day", "2031-05-10T00:00:00Z", "2031-05-11T00:00:00Z");
    expect(activitiesOverlap(allDay, at("next", "2031-05-11T00:00:00Z", "2031-05-11T09:00:00Z"))).toBe(false);
    expect(activitiesOverlap(allDay, at("late", "2031-05-10T23:00:00Z", "2031-05-11T01:00:00Z"))).toBe(true);
    const camp = at("camp", "2031-05-09T09:00:00Z", "2031-05-12T17:00:00Z");
    expect(activitiesOverlap(camp, at("mid", "2031-05-11T14:00:00Z", "2031-05-11T15:00:00Z"))).toBe(true);
    expect(activitiesOverlap(camp, at("after", "2031-05-12T17:00:00Z", "2031-05-12T18:00:00Z"))).toBe(false);
  });

  it("accepts Date values and ignores unreadable or reversed times safely", () => {
    expect(activitiesOverlap(
      { id: "a", title: "A", startDateTime: new Date("2031-05-10T09:00:00Z"), endDateTime: new Date("2031-05-10T10:00:00Z") },
      { id: "b", title: "B", startDateTime: new Date("2031-05-10T09:30:00Z"), endDateTime: new Date("2031-05-10T09:45:00Z") },
    )).toBe(true);
    expect(activitiesOverlap(at("x", "not a date", "2031-05-10T10:00:00Z"), at("y", "2031-05-10T09:00:00Z", "2031-05-10T10:00:00Z"))).toBe(false);
    // End before start counts as an instant at the start, so it can't overlap a neighbour it only touches.
    expect(activitiesOverlap(at("r", "2031-05-10T10:00:00Z", "2031-05-10T09:00:00Z"), at("n", "2031-05-10T09:00:00Z", "2031-05-10T10:00:00Z"))).toBe(false);
  });
});

describe("findOverlappingActivities", () => {
  it("returns each overlapping pair once, by start time", () => {
    const events = [
      at("c", "2031-05-10T13:00:00Z", "2031-05-10T14:00:00Z"),
      at("a", "2031-05-10T09:00:00Z", "2031-05-10T11:00:00Z"),
      at("b", "2031-05-10T10:00:00Z", "2031-05-10T12:00:00Z"),
      at("d", "2031-05-10T09:30:00Z", "2031-05-10T09:45:00Z"),
      at("a", "2031-05-10T09:00:00Z", "2031-05-10T11:00:00Z"),
    ];
    expect(findOverlappingActivities(events).map(([x, y]) => `${x.id}-${y.id}`)).toEqual(["a-d", "a-b"]);
  });

  it("finds nothing for back-to-back or single choices", () => {
    expect(findOverlappingActivities([])).toEqual([]);
    expect(findOverlappingActivities([at("a", "2031-05-10T09:00:00Z", "2031-05-10T10:00:00Z")])).toEqual([]);
    expect(findOverlappingActivities([
      at("a", "2031-05-10T09:00:00Z", "2031-05-10T10:00:00Z"),
      at("b", "2031-05-10T10:00:00Z", "2031-05-10T11:00:00Z"),
      at("c", "2031-05-10T11:00:00Z", "2031-05-10T12:00:00Z"),
    ])).toEqual([]);
  });
});

describe("overlapWarningText", () => {
  it("names the first pair and counts the rest", () => {
    const a = at("a", "2031-05-10T09:00:00Z", "2031-05-10T11:00:00Z");
    const b = at("b", "2031-05-10T10:00:00Z", "2031-05-10T12:00:00Z");
    const c = at("c", "2031-05-10T10:30:00Z", "2031-05-10T10:45:00Z");
    expect(overlapWarningText([])).toBeNull();
    expect(overlapWarningText([[a, b]])).toBe("“Session a” and “Session b” overlap in time. You can still choose both, but you may not be able to attend all of each.");
    expect(overlapWarningText(findOverlappingActivities([a, b, c]))).toContain("and 2 other pairs do too");
  });
});
