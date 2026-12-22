import { describe, expect, it } from "vitest";
import { generateScanCode } from "@/lib/passTokens";
import { eventCheckInDays } from "@/lib/checkInDays";
import {
  completedOfflineQueueIds,
  isQueuedOffline,
  markOfflineCheckIn,
  matchOfflineAttendee,
  offlineCheckedInAt,
  offlineRosterDay,
  offlineRosterNeedsRefresh,
  offlineSyncEntries,
  OFFLINE_ROSTER_VERSION,
  type OfflineAttendee,
  type OfflineRoster,
} from "@/lib/offline-checkin.client";

// A three-day event in a non-UTC zone; new days start at 04:00 local time.
const event = { startDateTime: "2031-03-06T03:30:00.000Z", endDateTime: "2031-03-08T12:30:00.000Z", timezone: "Asia/Kolkata", checkInDayStartMinute: 240 };
const days = eventCheckInDays(event);

const row = (overrides: Partial<OfflineAttendee> = {}): OfflineAttendee => ({
  rsvpId: "rsvp_1",
  ticketToken: "ticket-1",
  displayName: "Ada",
  email: null,
  status: "CONFIRMED",
  checkedInAt: null,
  ...overrides,
});

const dailyRoster = (rows: OfflineAttendee[], rosterDay = days[0]!.date): OfflineRoster => ({
  eventId: "event_1",
  generatedAt: "2031-03-06T04:00:00.000Z",
  expiresAt: "2031-03-07T04:00:00.000Z",
  version: OFFLINE_ROSTER_VERSION,
  dailyCheckIn: true,
  checkInDays: days,
  rosterDay,
  timezone: event.timezone,
  checkInDayStartMinute: event.checkInDayStartMinute,
  rows,
});

describe("offline per-day check-in", () => {
  it("has three event days", () => {
    expect(days.map((day) => day.date)).toEqual(["2031-03-06", "2031-03-07", "2031-03-08"]);
  });

  it("asks for a fresh roster when the roster and the event disagree on per-day check-in", () => {
    const oldRoster = { rows: [row()] } as Pick<OfflineRoster, "dailyCheckIn" | "checkInDays">;
    expect(offlineRosterNeedsRefresh(oldRoster, { dailyCheckIn: true })).toBe(true);
    expect(offlineRosterNeedsRefresh(oldRoster, { dailyCheckIn: false })).toBe(false);
    expect(offlineRosterNeedsRefresh(dailyRoster([row()]), { dailyCheckIn: true })).toBe(false);
    expect(offlineRosterNeedsRefresh(dailyRoster([row()]), { dailyCheckIn: false })).toBe(true);
    expect(offlineRosterNeedsRefresh(undefined, { dailyCheckIn: true })).toBe(false);
  });

  it("works out today in the event's zone and clamps it to the event", () => {
    const roster = dailyRoster([row()]);
    // 03:00 local on 7 March is still day 1 (new days start at 04:00).
    expect(offlineRosterDay(roster, new Date("2031-03-06T21:30:00.000Z"))?.number).toBe(1);
    expect(offlineRosterDay(roster, new Date("2031-03-06T23:00:00.000Z"))?.number).toBe(2);
    expect(offlineRosterDay(roster, new Date("2031-03-01T10:00:00.000Z"))?.number).toBe(1);
    expect(offlineRosterDay(roster, new Date("2031-03-20T10:00:00.000Z"))?.number).toBe(3);
    expect(offlineRosterDay({ rows: [] } as unknown as OfflineRoster)).toBeNull();
  });

  it("reads and records check-ins per day, leaving other days alone", () => {
    const roster = dailyRoster([row({ dayCheckIns: { "2031-03-06": "2031-03-06T05:00:00.000Z" }, checkedInAt: "2031-03-06T05:00:00.000Z" })]);
    const attendee = roster.rows[0]!;
    expect(offlineCheckedInAt(attendee, days[0]!)).toBe("2031-03-06T05:00:00.000Z");
    expect(offlineCheckedInAt(attendee, days[1]!)).toBeNull();
    const next = markOfflineCheckIn(roster, "rsvp_1", "2031-03-07T05:00:00.000Z", days[1]!);
    expect(next.rows[0]!.dayCheckIns).toEqual({ "2031-03-06": "2031-03-06T05:00:00.000Z", "2031-03-07": "2031-03-07T05:00:00.000Z" });
    // checkedInAt describes the roster's day, so it is unchanged by a day-2 check-in.
    expect(next.rows[0]!.checkedInAt).toBe("2031-03-06T05:00:00.000Z");
    // Rosters without per-day check-in behave as before.
    const plain = { ...roster, dailyCheckIn: undefined, checkInDays: undefined, rows: [row()] };
    expect(markOfflineCheckIn(plain, "rsvp_1", "2031-03-06T06:00:00.000Z", null).rows[0]!.checkedInAt).toBe("2031-03-06T06:00:00.000Z");
    expect(offlineCheckedInAt(row({ checkedInAt: "x" }), null)).toBe("x");
  });

  it("de-duplicates the queue per person and day; old items without a day block every day", () => {
    const queue = [{ rsvpId: "rsvp_1", day: "2031-03-06" }];
    expect(isQueuedOffline(queue, "rsvp_1", days[0]!)).toBe(true);
    expect(isQueuedOffline(queue, "rsvp_1", days[1]!)).toBe(false);
    expect(isQueuedOffline(queue, "rsvp_2", days[0]!)).toBe(false);
    expect(isQueuedOffline([{ rsvpId: "rsvp_1" }], "rsvp_1", days[1]!)).toBe(true);
    expect(isQueuedOffline(queue, "rsvp_1", null)).toBe(true);
  });

  it("sends a day only for items that recorded one, and clears the queue per item", () => {
    const items = [
      { id: "q1-aaaaaaaa", eventId: "event_1", rsvpId: "rsvp_1", checkedInAt: "2031-03-06T05:00:00.000Z", force: false, day: "2031-03-06" },
      { id: "q2-aaaaaaaa", eventId: "event_1", rsvpId: "rsvp_1", checkedInAt: "2031-03-07T05:00:00.000Z", force: false, day: "2031-03-07" },
      { id: "q3-aaaaaaaa", eventId: "event_1", rsvpId: "rsvp_2", checkedInAt: "2031-03-06T06:00:00.000Z", force: false },
    ];
    expect(offlineSyncEntries(items)).toEqual([
      { rsvpId: "rsvp_1", clientMutationId: "q1-aaaaaaaa", checkedInAt: "2031-03-06T05:00:00.000Z", force: false, day: "2031-03-06" },
      { rsvpId: "rsvp_1", clientMutationId: "q2-aaaaaaaa", checkedInAt: "2031-03-07T05:00:00.000Z", force: false, day: "2031-03-07" },
      { rsvpId: "rsvp_2", clientMutationId: "q3-aaaaaaaa", checkedInAt: "2031-03-06T06:00:00.000Z", force: false },
    ]);
    // Day 2 failed: only day 1 and the other person are cleared.
    expect(completedOfflineQueueIds(items, { syncedIds: ["rsvp_1", "rsvp_2"], alreadyCheckedInIds: [], completedMutationIds: ["q1-aaaaaaaa", "q3-aaaaaaaa"] })).toEqual(["q1-aaaaaaaa", "q3-aaaaaaaa"]);
    // A server that doesn't report mutation ids: by person, as before.
    expect(completedOfflineQueueIds(items, { syncedIds: ["rsvp_2"], alreadyCheckedInIds: [] })).toEqual(["q3-aaaaaaaa"]);
  });

  it("keeps matching pass codes on version 2 rosters (saved before per-day check-in)", () => {
    const pass = generateScanCode();
    expect(matchOfflineAttendee({ version: 2, isGrouped: true, rows: [row()] }, pass)).toEqual({ kind: "pass-not-in-roster" });
    expect(matchOfflineAttendee({ rows: [row()] }, pass)).toEqual({ kind: "stale-roster" });
  });
});
