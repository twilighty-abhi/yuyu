import { describe, expect, it } from "vitest";
import { conflictingTrackSessionIds, effectiveEventProgram } from "@/lib/eventProgram";

describe("effectiveEventProgram", () => {
  const session = (id: string, start: string, end: string, sortOrder: number, delayMinutes: number) => ({ id, startDateTime: new Date(start), endDateTime: new Date(end), sortOrder, delayMinutes });

  it("keeps planned times when there are no live delays", () => {
    const [first] = effectiveEventProgram([session("one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 0)]);
    expect(first.cumulativeDelayMinutes).toBe(0);
    expect(first.effectiveStartDateTime).toEqual(first.startDateTime);
    expect(first.effectiveEndDateTime).toEqual(first.endDateTime);
  });

  it("treats missing or invalid legacy delay values as no delay", () => {
    const legacy = { ...session("one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 0), delayMinutes: Number.NaN };
    const [first] = effectiveEventProgram([legacy]);
    expect(first.cumulativeDelayMinutes).toBe(0);
    expect(first.effectiveStartDateTime.toISOString()).toBe("2030-01-01T10:00:00.000Z");
  });

  it("cascades a delay only to sessions following the selected session", () => {
    const result = effectiveEventProgram([
      session("one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 15),
      session("two", "2030-01-01T11:00:00Z", "2030-01-01T12:00:00Z", 2, 0),
    ]);
    expect(result.map((item) => item.effectiveStartDateTime.toISOString())).toEqual(["2030-01-01T10:00:00.000Z", "2030-01-01T11:15:00.000Z"]);
  });

  it("accumulates multiple delays in stable chronological order", () => {
    const result = effectiveEventProgram([
      session("later", "2030-01-01T11:00:00Z", "2030-01-01T12:00:00Z", 2, 10),
      session("first", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 5),
      session("same-time", "2030-01-01T11:00:00Z", "2030-01-01T12:00:00Z", 3, 0),
    ]);
    expect(result.map((item) => item.id)).toEqual(["first", "later", "same-time"]);
    expect(result.map((item) => item.cumulativeDelayMinutes)).toEqual([0, 5, 15]);
  });

  it("cascades delays only within the affected track", () => {
    const result = effectiveEventProgram([
      { ...session("main-one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 20), trackId: "main" },
      { ...session("workshop-one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 0), trackId: "workshop" },
      { ...session("main-two", "2030-01-01T11:00:00Z", "2030-01-01T12:00:00Z", 2, 0), trackId: "main" },
      { ...session("workshop-two", "2030-01-01T11:00:00Z", "2030-01-01T12:00:00Z", 2, 0), trackId: "workshop" },
    ]);
    expect(result.find((item) => item.id === "main-two")?.effectiveStartDateTime.toISOString()).toBe("2030-01-01T11:20:00.000Z");
    expect(result.find((item) => item.id === "workshop-two")?.effectiveStartDateTime.toISOString()).toBe("2030-01-01T11:00:00.000Z");
  });

  it("lets a break absorb a delay instead of moving the rest of the day", () => {
    const result = effectiveEventProgram([
      session("before-lunch", "2027-03-01T11:00:00Z", "2027-03-01T12:00:00Z", 0, 10),
      session("after-lunch", "2027-03-01T14:00:00Z", "2027-03-01T15:00:00Z", 1, 0),
    ]);
    expect(result.find((item) => item.id === "after-lunch")?.effectiveStartDateTime.toISOString()).toBe("2027-03-01T14:00:00.000Z");
  });

  it("does not carry the last overrun of day 1 into day 2", () => {
    const result = effectiveEventProgram([
      session("d1-am", "2027-03-01T09:00:00Z", "2027-03-01T10:00:00Z", 0, 0),
      session("d1-pm", "2027-03-01T16:00:00Z", "2027-03-01T17:00:00Z", 1, 45),
      session("d2-am", "2027-03-02T09:00:00Z", "2027-03-02T10:00:00Z", 2, 0),
    ]);
    const keynote = result.find((item) => item.id === "d2-am")!;
    expect(keynote.effectiveStartDateTime.toISOString()).toBe("2027-03-02T09:00:00.000Z");
    expect(keynote.cumulativeDelayMinutes).toBe(0);
  });

  it("carries only the part of a delay that a short break doesn't absorb", () => {
    const result = effectiveEventProgram([
      session("one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 0, 30),
      session("two", "2030-01-01T11:10:00Z", "2030-01-01T12:00:00Z", 1, 0),
      session("three", "2030-01-01T12:00:00Z", "2030-01-01T13:00:00Z", 2, 0),
    ]);
    expect(result.map((item) => item.cumulativeDelayMinutes)).toEqual([0, 20, 20]);
  });

  it("flags overlaps inside a track but permits parallel sessions across tracks", () => {
    const conflicts = conflictingTrackSessionIds([
      { ...session("main-one", "2030-01-01T10:00:00Z", "2030-01-01T11:00:00Z", 1, 0), trackId: "main" },
      { ...session("main-two", "2030-01-01T10:30:00Z", "2030-01-01T11:30:00Z", 2, 0), trackId: "main" },
      { ...session("workshop", "2030-01-01T10:30:00Z", "2030-01-01T11:30:00Z", 1, 0), trackId: "workshop" },
    ]);
    expect([...conflicts].sort()).toEqual(["main-one", "main-two"]);
  });
});
