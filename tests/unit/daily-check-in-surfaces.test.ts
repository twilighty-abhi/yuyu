import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { webhookDataSchemas } from "@/lib/webhooks/payloads";
import { toTicketCheckInState, ticketCheckedInAt, type TicketCheckIn } from "@/lib/ticketCheckInState";
import { attendeeCheckInDay, attendeeStatusWhere, attendeeViewSearchParams, parseAttendeeViewSearchParams } from "@/lib/attendeeListQuery";
import { sanitizeViewParams, viewParam } from "@/lib/savedViews";
import { calculateReportCheckInDays } from "@/lib/eventReport";
import { dayCheckInSnapshotSchema, toDayCheckInSnapshot } from "@/lib/dayCheckInSnapshot";
import { eventCheckInDays } from "@/lib/checkInDays";
import { publishTicketCheckedIn, subscribeTicketCheckedIn } from "@/lib/ticketCheckInEvents";

const event = { startDateTime: new Date("2030-03-06T09:00:00Z"), endDateTime: new Date("2030-03-08T18:00:00Z"), timezone: "UTC", checkInDayStartMinute: 240 };
const days = eventCheckInDays(event);

const ref = { kind: "event", id: "e1", occurrenceId: null, title: "Weekend", slug: "weekend", startDateTime: "2030-03-06T09:00:00.000Z", endDateTime: "2030-03-08T18:00:00.000Z", timezone: "UTC" };
const registration = { id: "r1", status: "CONFIRMED", displayName: "Ada", registeredAt: "2030-01-01T00:00:00.000Z", checkedInAt: "2030-03-06T10:00:00.000Z" };

describe("per-day webhook payloads", () => {
  it("accepts a check-in without a day, exactly as before", () => {
    expect(webhookDataSchemas["checkin.created"].safeParse({ event: ref, registration, checkedInAt: "2030-03-06T10:00:00.000Z" }).success).toBe(true);
    expect(webhookDataSchemas["checkin.undone"].safeParse({ event: ref, registration, undoneAt: "2030-03-06T10:00:00.000Z" }).success).toBe(true);
  });

  it("accepts a day of { date, number } and nothing more", () => {
    const day = { date: "2030-03-07", number: 2 };
    expect(webhookDataSchemas["checkin.created"].safeParse({ event: ref, registration, checkedInAt: "2030-03-07T10:00:00.000Z", day }).success).toBe(true);
    expect(webhookDataSchemas["checkin.undone"].safeParse({ event: ref, registration, undoneAt: "2030-03-07T10:00:00.000Z", day }).success).toBe(true);
    expect(webhookDataSchemas["checkin.created"].safeParse({ event: ref, registration, checkedInAt: "2030-03-07T10:00:00.000Z", day: { ...day, label: "Day 2" } }).success).toBe(false);
    expect(webhookDataSchemas["checkin.created"].safeParse({ event: ref, registration, checkedInAt: "2030-03-07T10:00:00.000Z", day: { date: "7 March", number: 2 } }).success).toBe(false);
    expect(webhookDataSchemas["checkin.created"].safeParse({ event: ref, registration, checkedInAt: "2030-03-07T10:00:00.000Z", day: { date: "2030-03-07", number: 0 } }).success).toBe(false);
  });
});

describe("ticket check-in state", () => {
  it("keeps the old shape for events without per-day check-in", () => {
    const at = new Date("2030-03-06T10:00:00Z");
    const ticket: TicketCheckIn = { rsvpId: "r1", checkedInAt: at, daily: null };
    expect(toTicketCheckInState(ticket)).toStrictEqual({ checkedIn: true, checkedInAt: at.toISOString() });
    expect(toTicketCheckInState(null)).toStrictEqual({ checkedIn: false, checkedInAt: null });
  });

  it("describes today for per-day events and lists every day", () => {
    const dayOne = new Date("2030-03-06T10:00:00Z");
    const ticket: TicketCheckIn = { rsvpId: "r1", checkedInAt: dayOne, daily: { days, today: days[1]!, dayCheckIns: new Map([["2030-03-06", dayOne]]) } };
    expect(ticketCheckedInAt(ticket)).toBeNull();
    expect(toTicketCheckInState(ticket)).toStrictEqual({
      checkedIn: false,
      checkedInAt: null,
      day: { date: "2030-03-07", number: 2, label: days[1]!.label },
      days: [
        { date: "2030-03-06", number: 1, checkedInAt: dayOne.toISOString() },
        { date: "2030-03-07", number: 2, checkedInAt: null },
        { date: "2030-03-08", number: 3, checkedInAt: null },
      ],
    });
  });
});

describe("guest list day filter", () => {
  it("keeps a day only when it is one of the event's days", () => {
    expect(attendeeCheckInDay("2030-03-07", days.map((day) => day.date))).toBe("2030-03-07");
    expect(attendeeCheckInDay("2030-03-09", days.map((day) => day.date))).toBeNull();
    expect(attendeeCheckInDay("2030-03-07", null)).toBeNull();
    expect(attendeeCheckInDay(undefined, days.map((day) => day.date))).toBeNull();
  });

  it("counts entry on that day for the checked-in chips only", () => {
    const onDay = { day: new Date("2030-03-07T00:00:00.000Z") };
    expect(attendeeStatusWhere("checkedIn", "2030-03-07")).toEqual({ dayCheckIns: { some: onDay } });
    expect(attendeeStatusWhere("notCheckedIn", "2030-03-07")).toEqual({ status: "CONFIRMED", dayCheckIns: { none: onDay } });
    expect(attendeeStatusWhere("checkedIn")).toEqual({ checkedInAt: { not: null } });
    expect(attendeeStatusWhere("going", "2030-03-07")).toEqual({ status: "CONFIRMED" });
  });

  it("round-trips the day through the export link and saved views", () => {
    const query = attendeeViewSearchParams({ query: "", status: "checkedIn", kind: "all", team: "all", day: "2030-03-07" });
    expect(query).toBe("status=checkedIn&day=2030-03-07");
    expect(parseAttendeeViewSearchParams(new URLSearchParams(query))).toMatchObject({ status: "checkedIn", day: "2030-03-07" });
    expect(parseAttendeeViewSearchParams(new URLSearchParams("day=tomorrow"))).toBeNull();
    expect(sanitizeViewParams("GUESTS_PEOPLE", { day: "2030-03-07", status: "checkedIn" })).toEqual({ day: "2030-03-07", status: "checkedIn" });
    expect(sanitizeViewParams("GUESTS_PEOPLE", { day: "<script>" })).toEqual({});
    expect(sanitizeViewParams("GUESTS_TEAMS", { day: "2030-03-07" })).toEqual({});
    expect(viewParam({}, "day")).toBe("");
  });
});

describe("report and undo snapshots", () => {
  it("counts confirmed guests per day", () => {
    const rsvps = [
      { status: "CONFIRMED" as const, dayCheckIns: [{ day: new Date("2030-03-06T00:00:00Z") }, { day: new Date("2030-03-07T00:00:00Z") }] },
      { status: "CONFIRMED" as const, dayCheckIns: [{ day: new Date("2030-03-06T00:00:00Z") }] },
      { status: "WAITLISTED" as const, dayCheckIns: [{ day: new Date("2030-03-08T00:00:00Z") }] },
    ];
    expect(calculateReportCheckInDays(days, rsvps).map((day) => [day.number, day.checkedIn])).toEqual([[1, 2], [2, 1], [3, 0]]);
  });

  it("snapshots day check-ins with known sources only and validates them on restore", () => {
    const snapshot = toDayCheckInSnapshot([
      { day: new Date("2030-03-06T00:00:00Z"), checkedInAt: new Date("2030-03-06T10:00:00Z"), source: "online" },
      { day: new Date("2030-03-07T00:00:00Z"), checkedInAt: new Date("2030-03-07T10:00:00Z"), source: "unknown" },
    ]);
    expect(snapshot).toEqual([{ day: "2030-03-06", checkedInAt: "2030-03-06T10:00:00.000Z", source: "online" }]);
    expect(dayCheckInSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(dayCheckInSnapshotSchema.safeParse(undefined).success).toBe(true);
    expect(dayCheckInSnapshotSchema.safeParse([{ day: "2030-02-30", checkedInAt: "2030-03-06T10:00:00.000Z", source: "online" }]).success).toBe(false);
  });
});

describe("live ticket messages", () => {
  it("carry the day for per-day check-ins and drop a malformed one", async () => {
    delete process.env.REDIS_URL;
    const received: unknown[] = [];
    const stop = subscribeTicketCheckedIn("rsvp_day_1", (message) => received.push(message));
    publishTicketCheckedIn({ rsvpId: "rsvp_day_1", checkedInAt: "2030-03-07T10:00:00Z", day: "2030-03-07" });
    publishTicketCheckedIn({ rsvpId: "rsvp_day_1", checkedInAt: "2030-03-07T11:00:00Z", day: "not-a-day" });
    publishTicketCheckedIn({ rsvpId: "rsvp_day_1", checkedInAt: "2030-03-07T12:00:00Z" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();
    expect(received).toEqual([
      { checkedInAt: "2030-03-07T10:00:00.000Z", day: "2030-03-07" },
      { checkedInAt: "2030-03-07T11:00:00.000Z" },
      { checkedInAt: "2030-03-07T12:00:00.000Z" },
    ]);
  });
});
