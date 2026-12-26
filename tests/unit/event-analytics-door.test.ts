import { describe, expect, it } from "vitest";
import {
  LIVE_LEAD_MS,
  MAX_OPERATORS,
  foldDoorSources,
  isDoorLive,
  liveRate,
  liveSentence,
  operatorRows,
  parseLiveDoor,
  peakMinute,
  shouldPollLive,
  summariseMinutes,
  sustainedRate,
  type LiveDoor,
} from "@/components/event-dashboard/analytics/doorOps";

const base = Date.UTC(2027, 2, 6, 18, 0);
const at = (minute: number) => new Date(base + minute * 60_000);
const row = (minute: number, checkIns: number, undos = 0) => ({ minute: at(minute), checkIns, undos });

describe("peak minute", () => {
  it("picks the busiest minute and keeps the earliest on a tie", () => {
    expect(peakMinute([row(3, 4), row(1, 7), row(9, 7), row(2, 0, 5)])).toEqual({ minute: at(1), count: 7 });
  });

  it("is empty when nothing was checked in (undos alone are not a peak)", () => {
    expect(peakMinute([])).toBeNull();
    expect(peakMinute([row(0, 0, 3)])).toBeNull();
  });
});

describe("sustained rate", () => {
  it("measures the busiest five clock minutes, skipping silent minutes", () => {
    // 10 + 0 + 0 + 0 + 6 inside 0..4; 6 + 9 + 9 inside 4..8 is busier.
    const result = sustainedRate([row(0, 10), row(4, 6), row(6, 9), row(8, 9), row(30, 20)]);
    expect(result).toEqual({ start: at(4), count: 24, perMinute: 4.8 });
  });

  it("never joins minutes that are five or more minutes apart", () => {
    expect(sustainedRate([row(0, 5), row(5, 5)])).toEqual({ start: at(-4), count: 5, perMinute: 1 });
  });

  it("works on unsorted input, ignores undo-only minutes and keeps the earliest tie", () => {
    expect(sustainedRate([row(20, 3), row(0, 3), row(10, 0, 9)])).toEqual({ start: at(-4), count: 3, perMinute: 0.6 });
    expect(sustainedRate([])).toBeNull();
  });

  it("summarises totals, undos, peak and stretch together", () => {
    const summary = summariseMinutes([row(0, 2, 1), row(1, 3), row(2, 0, 2)]);
    expect(summary.checkIns).toBe(5);
    expect(summary.undos).toBe(3);
    expect(summary.peak).toEqual({ minute: at(1), count: 3 });
    expect(summary.sustained?.count).toBe(5);
  });
});

describe("door sources", () => {
  it("splits the Yuyu app out of the desk and keeps station and offline apart", () => {
    expect(
      foldDoorSources([
        { source: "online", count: 5 },
        { source: "mobile-scan", count: 3 },
        { source: "mobile-manual", count: 2 },
        { source: "venue-station", count: 7 },
        { source: "offline-sync", count: 4 },
        { source: "api", count: 2 },
        { source: null, count: 1 },
      ]),
    ).toEqual({ desk: 6, mobile: 5, station: 7, offline: 4, api: 2 });
  });
});

describe("operator rows", () => {
  it("names people (never anything else), folds station and removed accounts, busiest first", () => {
    const result = operatorRows([
      { actorUserId: "u1", station: false, name: "Asha", checkIns: 3, undos: 0 },
      { actorUserId: "u2", station: false, name: "  ", checkIns: 9, undos: 1 },
      { actorUserId: null, station: true, name: null, checkIns: 12, undos: 2 },
      { actorUserId: null, station: false, name: null, checkIns: 1, undos: 0 },
      { actorUserId: null, station: false, api: true, name: null, checkIns: 4, undos: 1 },
    ]);
    expect(result.rows).toEqual([
      { kind: "person", label: "Unnamed account", checkIns: 9, undos: 1 },
      { kind: "person", label: "Asha", checkIns: 3, undos: 0 },
      { kind: "station", label: "Door station", checkIns: 12, undos: 2 },
      { kind: "api", label: "Machine API", checkIns: 4, undos: 1 },
      { kind: "removed", label: "Removed account", checkIns: 1, undos: 0 },
    ]);
    expect(result.others).toBeNull();
  });

  it("sums people past the cap into one line", () => {
    const many = Array.from({ length: MAX_OPERATORS + 3 }, (_, index) => ({ actorUserId: `u${index}`, station: false, name: `Person ${index}`, checkIns: 100 - index, undos: 1 }));
    const result = operatorRows(many);
    expect(result.rows).toHaveLength(MAX_OPERATORS);
    expect(result.others).toEqual({ people: 3, checkIns: 100 - MAX_OPERATORS + (100 - MAX_OPERATORS - 1) + (100 - MAX_OPERATORS - 2), undos: 3 });
  });
});

describe("live now", () => {
  const event = { startDateTime: new Date(base), endDateTime: new Date(base + 4 * 3_600_000) };

  it("shows from two hours before the start until the end", () => {
    expect(isDoorLive(event, new Date(base - LIVE_LEAD_MS - 1))).toBe(false);
    expect(isDoorLive(event, new Date(base - LIVE_LEAD_MS))).toBe(true);
    expect(isDoorLive(event, new Date(base + 3_600_000))).toBe(true);
    expect(isDoorLive(event, event.endDateTime)).toBe(true);
    expect(isDoorLive(event, new Date(event.endDateTime.getTime() + 1))).toBe(false);
  });

  it("polls only while visible, online and before the end", () => {
    const now = base;
    expect(shouldPollLive({ visible: true, online: true, now, endsAt: now + 1 })).toBe(true);
    expect(shouldPollLive({ visible: false, online: true, now, endsAt: now + 1 })).toBe(false);
    expect(shouldPollLive({ visible: true, online: false, now, endsAt: now + 1 })).toBe(false);
    expect(shouldPollLive({ visible: true, online: true, now: now + 2, endsAt: now + 1 })).toBe(false);
  });

  const live: LiveDoor = { asOf: new Date(base).toISOString(), going: 120, checkedIn: 41, day: null, arrivalsLast15Minutes: 23, arrivalsLastHour: 41, lists: [{ id: "list_1", collected: 4, eligible: 41 }] };

  it("accepts exactly the documented counts", () => {
    expect(parseLiveDoor(JSON.parse(JSON.stringify(live)))).toEqual(live);
    expect(parseLiveDoor({ ...live, day: 2 })).toEqual({ ...live, day: 2 });
  });

  it("refuses extra keys, names, negative or fractional counts and bad shapes", () => {
    expect(parseLiveDoor({ ...live, guestName: "Asha" })).toBeNull();
    expect(parseLiveDoor({ ...live, lists: [{ id: "list_1", collected: 4, eligible: 41, name: "Lunch" }] })).toBeNull();
    expect(parseLiveDoor({ ...live, going: -1 })).toBeNull();
    expect(parseLiveDoor({ ...live, checkedIn: 1.5 })).toBeNull();
    expect(parseLiveDoor({ ...live, day: 0 })).toBeNull();
    expect(parseLiveDoor({ ...live, asOf: "yesterday" })).toBeNull();
    expect(parseLiveDoor({ ...live, lists: "none" })).toBeNull();
    expect(parseLiveDoor(null)).toBeNull();
    expect(parseLiveDoor([live])).toBeNull();
  });

  it("describes the rate and the numbers in plain words", () => {
    expect(liveRate(live)).toBe(1.5);
    expect(liveSentence(live)).toBe("41 checked in so far of 120 going. 23 check-ins in the last 15 minutes.");
    expect(liveSentence({ ...live, day: 2, arrivalsLast15Minutes: 1 })).toBe("41 checked in on day 2 of 120 going. 1 check-in in the last 15 minutes.");
  });
});
