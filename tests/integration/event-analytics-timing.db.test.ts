import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { loadLeadTime, loadSeriesLeadTimes, loadSignupDays, loadSignupHeatmap, loadSignupPace } from "@/lib/eventDashboard/timing";
import { dayCountsFromDates } from "@/components/event-dashboard/analytics/metrics";
import { generateScanCode, generateViewToken } from "@/lib/passTokens";

/*
 * Registration timing loaders (lib/eventDashboard/timing.ts) against real
 * rows: counted in PostgreSQL in the event's time zone (including a week
 * across a daylight-saving change), limited to one event, and without crew,
 * door walk-ins or children registered with a parent.
 */

const suffix = randomUUID().replace(/-/g, "");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let orgId: string;
let counter = 0;

async function makeEvent(overrides: { start?: Date; timezone?: string; groupId?: string } = {}) {
  counter += 1;
  const start = overrides.start ?? new Date("2026-11-10T18:00:00Z");
  return prisma.event.create({
    data: {
      organisationId: orgId,
      title: `Timing event ${counter}`,
      slug: `timing-event-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * HOUR),
      timezone: overrides.timezone ?? "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      ...(overrides.groupId ? { eventGroupId: overrides.groupId, groupRole: EventGroupRole.MAIN_ENTRY } : {}),
      page: { create: { isPublished: true } },
    },
  });
}

async function addGuest(target: { eventId?: string; eventInstanceId?: string }, createdAt: Date, extra: { status?: RsvpStatus; checkedInAt?: Date; isCrew?: boolean } = {}) {
  counter += 1;
  const email = `timing-guest-${counter}-${suffix}@example.test`;
  return prisma.rSVP.create({
    data: { ...target, status: extra.status ?? RsvpStatus.CONFIRMED, attendeeKey: `guest:${email}`, guestName: `Guest ${counter}`, guestEmail: email, createdAt, checkedInAt: extra.checkedInAt ?? null, isCrew: extra.isCrew ?? false },
  });
}

/** A child registered with their parent: the same moment, never counted as a sign-up of its own. */
async function addChild(eventId: string, parent: { id: string; guestEmail: string | null }, createdAt: Date) {
  return prisma.rSVP.create({
    data: {
      eventId,
      status: RsvpStatus.CONFIRMED,
      attendeeKey: `child:${parent.id}:1`,
      guestName: "Child",
      guestEmail: parent.guestEmail,
      guardianRsvpId: parent.id,
      guardianName: "Parent",
      guardianEmail: parent.guestEmail,
      guardianConsentAt: createdAt,
      guardianConsentVersion: "test",
      createdAt,
    },
  });
}

/** A pass holder added at the door (needs an event group and a pass). */
async function addWalkIn(eventId: string, groupId: string, createdAt: Date) {
  counter += 1;
  const booking = await prisma.passBooking.create({ data: { eventGroupId: groupId, contactName: "Walk-in", contactEmail: `walkin-${counter}-${suffix}@example.test`, manageTokenHash: `timing-${counter}-${suffix}` } });
  const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: groupId, name: "Walk-in", scanCode: generateScanCode(), viewToken: generateViewToken() } });
  return prisma.rSVP.create({ data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: "Walk-in", guestEmail: booking.contactEmail, status: RsvpStatus.CONFIRMED, isWalkIn: true, createdAt, checkedInAt: createdAt } });
}

const ISO_WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** What Intl says the weekday and hour are in `timeZone`: the database must agree. */
function localSlot(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(date);
  return { weekday: ISO_WEEKDAY[parts.find((part) => part.type === "weekday")!.value]!, hour: Number(parts.find((part) => part.type === "hour")!.value) };
}

beforeAll(async () => {
  orgId = (await prisma.organisation.create({ data: { name: "Timing org", slug: `timing-${suffix}` } })).id;
});

afterAll(async () => {
  await prisma.event.deleteMany({ where: { organisationId: orgId } });
  await prisma.eventGroup.deleteMany({ where: { organisationId: orgId } });
  await prisma.eventSeries.deleteMany({ where: { organisationId: orgId } });
  await prisma.organisation.deleteMany({ where: { id: orgId } });
  await prisma.$disconnect();
});

// A week across the end of US daylight saving time (Sunday 1 November 2026, 2 AM EDT → 1 AM EST).
const DST_WEEK = [
  "2026-10-28T03:30:00Z", // Tue 27 Oct, 11:30 PM EDT
  "2026-10-31T04:10:00Z", // Sat 31 Oct, 12:10 AM EDT
  "2026-11-01T05:30:00Z", // Sun 1 Nov, 1:30 AM EDT
  "2026-11-01T06:30:00Z", // Sun 1 Nov, 1:30 AM EST
  "2026-11-01T23:15:00Z", // Sun 1 Nov, 6:15 PM EST
  "2026-11-02T04:59:00Z", // Sun 1 Nov, 11:59 PM EST
  "2026-11-02T05:01:00Z", // Mon 2 Nov, 12:01 AM EST
].map((value) => new Date(value));

describe("loadSignupHeatmap", () => {
  it("counts weekday and hour in the event's time zone across a clock change, like Intl", async () => {
    const zone = "America/New_York";
    const event = await makeEvent({ timezone: zone });
    for (const date of DST_WEEK) await addGuest({ eventId: event.id }, date);
    const other = await makeEvent({ timezone: zone });
    await addGuest({ eventId: other.id }, DST_WEEK[0]!);

    const rows = await loadSignupHeatmap(event.id, zone);
    const expected = new Map<string, number>();
    for (const date of DST_WEEK) {
      const slot = localSlot(date, zone);
      const key = `${slot.weekday}:${slot.hour}`;
      expected.set(key, (expected.get(key) ?? 0) + 1);
    }
    expect(new Map(rows.map((row) => [`${row.weekday}:${row.hour}`, row.count]))).toEqual(expected);
    // Both 1:30 AM sign-ups on the Sunday land in the same local hour.
    expect(rows.find((row) => row.weekday === 7 && row.hour === 1)?.count).toBe(2);
    expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(DST_WEEK.length);
  });

  it("leaves out crew, walk-ins and children, but keeps every status", async () => {
    const group = await prisma.eventGroup.create({ data: { organisationId: orgId, title: "Fair", slug: `fair-${suffix}`, startDateTime: new Date(), endDateTime: new Date(Date.now() + DAY), timezone: "UTC" } });
    const event = await makeEvent({ groupId: group.id });
    const at = new Date("2026-11-03T10:20:00Z");
    const parent = await addGuest({ eventId: event.id }, at);
    await addChild(event.id, parent, at);
    await addGuest({ eventId: event.id }, at, { status: RsvpStatus.WAITLISTED });
    await addGuest({ eventId: event.id }, at, { isCrew: true });
    await addWalkIn(event.id, group.id, at);

    expect(await loadSignupHeatmap(event.id, "UTC")).toEqual([{ weekday: 2, hour: 10, count: 2 }]);
  });

  it("falls back to UTC for a zone PostgreSQL does not know instead of failing", async () => {
    const event = await makeEvent();
    await addGuest({ eventId: event.id }, new Date("2026-11-03T10:20:00Z"));
    expect(await loadSignupHeatmap(event.id, "Not/AZone")).toEqual([{ weekday: 2, hour: 10, count: 1 }]);
  });
});

describe("loadSignupDays", () => {
  it("matches the local-day counts built from the raw dates, up to the cut-off", async () => {
    const zone = "America/New_York";
    const event = await makeEvent({ timezone: zone });
    for (const date of DST_WEEK) await addGuest({ eventId: event.id }, date);
    // Crew and children count on the timeline, as before (every registration).
    await addGuest({ eventId: event.id }, DST_WEEK[1]!, { isCrew: true });
    const until = new Date("2026-11-02T05:00:00Z");
    const after = await addGuest({ eventId: event.id }, new Date(until.getTime() + 1));
    void after;
    const other = await makeEvent({ timezone: zone });
    await addGuest({ eventId: other.id }, DST_WEEK[2]!);

    const days = await loadSignupDays(event.id, until, zone);
    const expected = dayCountsFromDates([...DST_WEEK, DST_WEEK[1]!].filter((date) => date <= until), zone);
    const sort = (list: Array<{ day: number }>) => [...list].sort((a, b) => a.day - b.day);
    expect(sort(days)).toEqual(sort(expected));
  });
});

describe("loadLeadTime", () => {
  it("counts whole days before the start with going and checked in, and the median", async () => {
    const start = new Date("2026-12-01T18:00:00Z");
    const event = await makeEvent({ start });
    const before = (days: number) => new Date(start.getTime() - days * DAY);
    await addGuest({ eventId: event.id }, before(0.5), { checkedInAt: start });
    await addGuest({ eventId: event.id }, before(2.2));
    await addGuest({ eventId: event.id }, before(2.9), { status: RsvpStatus.WAITLISTED });
    await addGuest({ eventId: event.id }, before(10), { checkedInAt: start });
    await addGuest({ eventId: event.id }, before(45));
    // Registered after the start: counted as less than a day.
    await addGuest({ eventId: event.id }, new Date(start.getTime() + HOUR));
    await addGuest({ eventId: event.id }, before(5), { isCrew: true });

    const lead = await loadLeadTime(event.id, start);
    const byDay = new Map(lead.days.map((row) => [row.day, row]));
    expect(byDay.get(0)).toEqual({ day: 0, count: 2, going: 2, checkedIn: 1 });
    expect(byDay.get(2)).toEqual({ day: 2, count: 2, going: 1, checkedIn: 0 });
    expect(byDay.get(10)).toEqual({ day: 10, count: 1, going: 1, checkedIn: 1 });
    expect(byDay.get(31)).toEqual({ day: 31, count: 1, going: 1, checkedIn: 0 });
    expect(lead.days.reduce((sum, row) => sum + row.count, 0)).toBe(6);
    // Lead days 0, 0.5, 2.2, 2.9, 10, 45: the median is 2.55.
    expect(lead.medianDays).toBeCloseTo(2.55, 6);
  });

  it("has no rows or median without sign-ups", async () => {
    const event = await makeEvent();
    expect(await loadLeadTime(event.id, event.startDateTime)).toEqual({ days: [], medianDays: null });
  });
});

describe("loadSignupPace", () => {
  it("counts confirmed, non-crew places taken in the last seven days and the days they came on", async () => {
    const now = new Date("2026-11-20T12:00:00Z");
    const event = await makeEvent({ start: new Date("2026-12-20T18:00:00Z"), timezone: "Asia/Kolkata" });
    await addGuest({ eventId: event.id }, new Date("2026-11-20T10:00:00Z"));
    // 19 Nov 20:00 UTC is 20 Nov 01:30 in Kolkata: the same local day as the one above.
    await addGuest({ eventId: event.id }, new Date("2026-11-19T20:00:00Z"));
    await addGuest({ eventId: event.id }, new Date("2026-11-15T10:00:00Z"));
    await addGuest({ eventId: event.id }, new Date("2026-11-15T11:00:00Z"), { status: RsvpStatus.WAITLISTED });
    await addGuest({ eventId: event.id }, new Date("2026-11-14T10:00:00Z"), { isCrew: true });
    await addGuest({ eventId: event.id }, new Date("2026-11-13T11:00:00Z"));
    expect(await loadSignupPace(event.id, now, "Asia/Kolkata")).toEqual({ lastWeek: 3, activeDays: 2 });
  });
});

describe("loadSeriesLeadTimes", () => {
  it("gives the median lead time per date of its own series only", async () => {
    const series = await prisma.eventSeries.create({
      data: { organisationId: orgId, title: "Weekly", slug: `weekly-${suffix}`, recurrenceRule: "FREQ=WEEKLY", timezone: "UTC", status: EventStatus.PUBLISHED },
    });
    const first = await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date("2026-12-01T18:00:00Z"), endDateTime: new Date("2026-12-01T19:00:00Z") } });
    const second = await prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date("2026-12-08T18:00:00Z"), endDateTime: new Date("2026-12-08T19:00:00Z") } });
    await addGuest({ eventInstanceId: first.id }, new Date("2026-11-30T18:00:00Z"));
    await addGuest({ eventInstanceId: first.id }, new Date("2026-11-28T18:00:00Z"));
    // A child registered with a parent is left out (crew are always one-off event tickets).
    const parent = await addGuest({ eventInstanceId: first.id }, new Date("2026-11-20T18:00:00Z"));
    await prisma.rSVP.create({
      data: {
        eventInstanceId: first.id,
        status: RsvpStatus.CONFIRMED,
        attendeeKey: `child:${parent.id}:1`,
        guestName: "Child",
        guestEmail: parent.guestEmail,
        guardianRsvpId: parent.id,
        guardianName: "Parent",
        guardianEmail: parent.guestEmail,
        guardianConsentAt: new Date("2026-11-20T18:00:00Z"),
        guardianConsentVersion: "test",
        createdAt: new Date("2026-11-20T18:00:00Z"),
      },
    });
    const leads = await loadSeriesLeadTimes(series.id, [first.id, second.id]);
    // Lead days 1, 3 and 11 (the child is left out): the median is 3.
    expect(leads.get(first.id)).toBeCloseTo(3, 6);
    expect(leads.has(second.id)).toBe(false);

    const otherSeries = await prisma.eventSeries.create({
      data: { organisationId: orgId, title: "Other", slug: `other-${suffix}`, recurrenceRule: "FREQ=WEEKLY", timezone: "UTC", status: EventStatus.PUBLISHED },
    });
    // An instance id from another series is ignored.
    expect((await loadSeriesLeadTimes(otherSeries.id, [first.id])).size).toBe(0);
  });
});
