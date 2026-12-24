import { createHash, randomUUID } from "node:crypto";
import { AttendanceResponse, EventPrivacyType, EventStatus, RegistrationFieldType, RegistrationMode, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { arrivalWindows, arrivalWindowsFromQuarters } from "@/components/event-dashboard/analytics/metrics";
import {
  loadAttendanceOutcome,
  loadArrivalQuarters,
  loadCheckInSources,
  loadDayCheckIns,
  loadRegistrationChoiceSummary,
  loadReturningGuests,
  loadSeriesOccurrenceStats,
  loadTeamMetrics,
} from "@/lib/eventDashboard/analytics";

/*
 * The deeper Analytics tab loaders (lib/eventDashboard/analytics.ts) against
 * real rows: every count stays inside its own event or series, only
 * confirmed guests are counted where the tab says so, and typed answers are
 * reduced to an "Other" count.
 */

const suffix = randomUUID().replace(/-/g, "");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let orgId: string;
let counter = 0;

async function makeEvent(overrides: { dailyCheckIn?: boolean; start?: Date; days?: number; registrationMode?: RegistrationMode } = {}) {
  counter += 1;
  const start = overrides.start ?? new Date(Date.now() - 2 * HOUR);
  return prisma.event.create({
    data: {
      organisationId: orgId,
      title: `Analytics event ${counter}`,
      slug: `analytics-event-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + (overrides.days ? (overrides.days - 1) * DAY + 8 * HOUR : 6 * HOUR)),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      dailyCheckIn: overrides.dailyCheckIn ?? false,
      registrationMode: overrides.registrationMode ?? RegistrationMode.INDIVIDUAL,
      ...(overrides.registrationMode === RegistrationMode.TEAM ? { teamMinSize: 1, teamMaxSize: 4 } : {}),
      page: { create: { isPublished: true } },
    },
  });
}

async function addGuest(target: { eventId?: string; eventInstanceId?: string }, status: RsvpStatus, extra: { checkedInAt?: Date; teamId?: string; isCrew?: boolean } = {}) {
  counter += 1;
  const email = `analytics-guest-${counter}-${suffix}@example.test`;
  return prisma.rSVP.create({
    data: { ...target, status, attendeeKey: `guest:${email}`, guestName: `Guest ${counter}`, guestEmail: email, checkedInAt: extra.checkedInAt ?? null, teamId: extra.teamId ?? null, isCrew: extra.isCrew ?? false },
  });
}

beforeAll(async () => {
  orgId = (await prisma.organisation.create({ data: { name: "Analytics org", slug: `analytics-${suffix}` } })).id;
});

afterAll(async () => {
  await prisma.event.deleteMany({ where: { organisationId: orgId } });
  await prisma.eventSeries.deleteMany({ where: { organisationId: orgId } });
  await prisma.organisation.deleteMany({ where: { id: orgId } });
  await prisma.$disconnect();
});

describe("check-in loaders", () => {
  it("counts only confirmed, checked-in guests of the event, by their latest check-in source", async () => {
    const event = await makeEvent();
    const other = await makeEvent();
    const at = (minutes: number) => new Date(event.startDateTime.getTime() + minutes * 60_000);

    const desk = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { checkedInAt: at(5) });
    const station = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { checkedInAt: at(20) });
    const resynced = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { checkedInAt: at(50) });
    const noHistory = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { checkedInAt: at(55) });
    await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED);
    // A waitlisted guest let in with an override is not part of "going".
    const override = await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED, { checkedInAt: at(10) });
    const elsewhere = await addGuest({ eventId: other.id }, RsvpStatus.CONFIRMED, { checkedInAt: at(15) });

    await prisma.checkInEvent.createMany({
      data: [
        { rsvpId: desk.id, action: "CHECKED_IN", source: "online", occurredAt: at(5) },
        { rsvpId: station.id, action: "CHECKED_IN", source: "venue-station", occurredAt: at(20) },
        // Checked in at the desk, undone, then synced from an offline device: the latest check-in wins.
        { rsvpId: resynced.id, action: "CHECKED_IN", source: "online", occurredAt: at(30) },
        { rsvpId: resynced.id, action: "CHECK_IN_UNDONE", source: "online", occurredAt: at(40) },
        { rsvpId: resynced.id, action: "CHECKED_IN", source: "offline-sync", occurredAt: at(50) },
        { rsvpId: override.id, action: "CHECKED_IN", source: "venue-station", occurredAt: at(10) },
        { rsvpId: elsewhere.id, action: "CHECKED_IN", source: "venue-station", occurredAt: at(15) },
      ],
    });
    void noHistory;

    // Counted per quarter hour in the database; the windows match the ones built from the raw times.
    const quarters = await loadArrivalQuarters(event.id);
    expect(quarters.reduce((sum, quarter) => sum + quarter.count, 0)).toBe(4);
    expect(Math.min(...quarters.map((quarter) => quarter.first))).toBe(at(5).getTime());
    expect(Math.max(...quarters.map((quarter) => quarter.last))).toBe(at(55).getTime());
    expect(arrivalWindowsFromQuarters(quarters, "Asia/Kolkata")).toEqual(arrivalWindows([at(5), at(20), at(50), at(55)], "Asia/Kolkata"));
    // A guest without history (older data) counts as the desk, like the PDF report.
    expect(await loadCheckInSources(event.id)).toEqual({ organiser: 2, station: 1, offline: 1 });
  });

  it("counts each day of a per-day event and the guests who came back", async () => {
    const start = new Date(Date.UTC(2026, 2, 6, 9, 0));
    const event = await makeEvent({ dailyCheckIn: true, start, days: 3 });
    const day = (n: number) => new Date(Date.UTC(2026, 2, 5 + n));
    const both = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { checkedInAt: new Date(start.getTime() + HOUR) });
    const first = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { checkedInAt: new Date(start.getTime() + 2 * HOUR) });
    const declined = await addGuest({ eventId: event.id }, RsvpStatus.REJECTED, { checkedInAt: new Date(start.getTime() + 2 * HOUR) });
    const row = (rsvpId: string, n: number) => ({ eventId: event.id, rsvpId, day: day(n), checkedInAt: new Date(day(n).getTime() + 10 * HOUR), source: "online" });
    await prisma.rsvpDayCheckIn.createMany({ data: [row(both.id, 1), row(both.id, 2), row(first.id, 1), row(declined.id, 1), row(declined.id, 3)] });

    const days = await loadDayCheckIns(event);
    expect(days.map((entry) => [entry.number, entry.checkedIn])).toEqual([
      [1, 2],
      [2, 1],
      [3, 0],
    ]);
    expect(await loadReturningGuests(event.id)).toBe(1);
  });
});

describe("loadRegistrationChoiceSummary", () => {
  it("counts choice answers of confirmed guests and never returns what someone typed", async () => {
    const event = await makeEvent();
    const form = await prisma.eventRegistrationForm.create({ data: { eventId: event.id } });
    const field = (key: string, type: RegistrationFieldType, sortOrder: number, options?: string[]) =>
      prisma.eventRegistrationField.create({ data: { formId: form.id, key, label: `Question ${key}`, type, sortOrder, options: options ?? undefined } });
    const tshirt = await field("tshirt", RegistrationFieldType.RADIO, 0, ["S", "M", "L"]);
    const diet = await field("diet", RegistrationFieldType.MULTI_SELECT, 1, ["Vegan", "Halal"]);
    const photos = await field("photos", RegistrationFieldType.CHECKBOX, 2);
    const bio = await field("bio", RegistrationFieldType.TEXT, 3);
    await field("unanswered", RegistrationFieldType.SELECT, 4, ["A", "B"]);

    const a = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED);
    const b = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED);
    const waitlisted = await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED);
    const secret = `typed-${suffix}`;
    await prisma.rsvpAnswer.createMany({
      data: [
        { rsvpId: a.id, fieldId: tshirt.id, valueText: "M" },
        { rsvpId: b.id, fieldId: tshirt.id, valueText: secret },
        { rsvpId: a.id, fieldId: diet.id, valueText: "Vegan" },
        { rsvpId: a.id, fieldId: diet.id, valueText: "Halal" },
        { rsvpId: b.id, fieldId: diet.id, valueText: "Vegan" },
        { rsvpId: a.id, fieldId: photos.id, valueBool: true },
        { rsvpId: b.id, fieldId: photos.id, valueBool: false },
        { rsvpId: a.id, fieldId: bio.id, valueText: secret },
        { rsvpId: waitlisted.id, fieldId: tshirt.id, valueText: "L" },
      ],
    });

    const summary = await loadRegistrationChoiceSummary(event.id);
    expect(JSON.stringify(summary)).not.toContain(secret);
    expect(summary.map((question) => question.id)).toEqual([tshirt.id, diet.id, photos.id]);
    const [shirt, diets, photo] = summary;
    expect(shirt).toMatchObject({ answered: 2, whole: 2 });
    expect(shirt!.choices).toEqual([
      { label: "S", count: 0 },
      { label: "M", count: 1 },
      { label: "L", count: 0 },
      { label: "Other", count: 1 },
    ]);
    expect(diets).toMatchObject({ answered: 2, whole: 2, choices: [{ label: "Vegan", count: 2 }, { label: "Halal", count: 1 }] });
    expect(photo).toMatchObject({ answered: 2, choices: [{ label: "Yes", count: 1 }, { label: "No", count: 1 }] });
  });

  it("returns nothing for an event without a form", async () => {
    const event = await makeEvent();
    expect(await loadRegistrationChoiceSummary(event.id)).toEqual([]);
  });
});

describe("loadAttendanceOutcome", () => {
  it("is null until someone was asked, then sets replies against the door", async () => {
    const event = await makeEvent();
    expect(await loadAttendanceOutcome(event.id)).toBeNull();
    const checkedIn = new Date();
    const ask = async (response: AttendanceResponse | null, status: RsvpStatus, door?: Date) => {
      const rsvp = await addGuest({ eventId: event.id }, status, { checkedInAt: door });
      await prisma.attendanceCheck.create({ data: { rsvpId: rsvp.id, eventId: event.id, tokenHash: createHash("sha256").update(randomUUID()).digest("hex"), sentAt: new Date(), response, respondedAt: response ? new Date() : null } });
    };
    await ask(AttendanceResponse.ATTENDING, RsvpStatus.CONFIRMED, checkedIn);
    await ask(AttendanceResponse.ATTENDING, RsvpStatus.CONFIRMED);
    await ask(AttendanceResponse.NOT_ATTENDING, RsvpStatus.CONFIRMED);
    await ask(null, RsvpStatus.CONFIRMED, checkedIn);
    await ask(null, RsvpStatus.CONFIRMED);
    // Cancelled since being asked: not "no reply".
    await ask(null, RsvpStatus.REJECTED);
    expect(await loadAttendanceOutcome(event.id)).toMatchObject({ coming: 2, notComing: 1, noReply: 2, comingCheckedIn: 1, noReplyCheckedIn: 1, notComingCheckedIn: 0 });
  });

  it("adds who said no but came, and the median reply time from the latest ask", async () => {
    const event = await makeEvent();
    const sent = new Date(Date.now() - 10 * HOUR);
    const ask = async (response: AttendanceResponse | null, replyAfterMinutes: number | null, door?: Date) => {
      const rsvp = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { checkedInAt: door });
      await prisma.attendanceCheck.create({
        data: {
          rsvpId: rsvp.id,
          eventId: event.id,
          tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
          sentAt: sent,
          response,
          respondedAt: replyAfterMinutes == null ? null : new Date(sent.getTime() + replyAfterMinutes * 60_000),
        },
      });
    };
    await ask(AttendanceResponse.ATTENDING, 30);
    await ask(AttendanceResponse.ATTENDING, 90);
    await ask(AttendanceResponse.NOT_ATTENDING, 240, new Date());
    // Replied before a later reminder moved sentAt: left out of the median.
    await ask(AttendanceResponse.NOT_ATTENDING, -60);
    await ask(null, null);
    const other = await makeEvent();
    const elsewhere = await addGuest({ eventId: other.id }, RsvpStatus.CONFIRMED, { checkedInAt: new Date() });
    await prisma.attendanceCheck.create({ data: { rsvpId: elsewhere.id, eventId: other.id, tokenHash: createHash("sha256").update(randomUUID()).digest("hex"), sentAt: sent, response: AttendanceResponse.NOT_ATTENDING, respondedAt: new Date(sent.getTime() + 1_000 * 60_000) } });

    const outcome = (await loadAttendanceOutcome(event.id))!;
    expect(outcome).toMatchObject({ coming: 2, notComing: 2, noReply: 1, notComingCheckedIn: 1 });
    expect(outcome.medianReplyMinutes).toBeCloseTo(90, 5);
  });
});

describe("loadTeamMetrics", () => {
  it("counts teams and solo registrants without crew or declined registrations", async () => {
    const event = await makeEvent({ registrationMode: RegistrationMode.TEAM });
    const team = (name: string, status: RsvpStatus) =>
      prisma.team.create({ data: { eventId: event.id, name, nameKey: name.toLowerCase(), status, joinToken: `join-${randomUUID()}`, manageTokenHash: `manage-${randomUUID()}` } });
    const red = await team("Red", RsvpStatus.CONFIRMED);
    const blue = await team("Blue", RsvpStatus.WAITLISTED);
    await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { teamId: red.id });
    await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { teamId: red.id });
    await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { teamId: red.id });
    await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED, { teamId: blue.id });
    await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED);
    await addGuest({ eventId: event.id }, RsvpStatus.REJECTED);
    await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { isCrew: true });

    expect(await loadTeamMetrics(event.id)).toEqual({ teams: 2, confirmedTeams: 1, soloRegistrants: 1, confirmedSoloRegistrants: 1, averageTeamSize: 2 });
  });
});

describe("loadSeriesOccurrenceStats", () => {
  it("counts each date of its own series only, newest finished first, then the next dates", async () => {
    const make = () =>
      prisma.eventSeries.create({ data: { organisationId: orgId, title: "Weekly", slug: `weekly-${counter++}-${suffix}`, recurrenceRule: "FREQ=WEEKLY", timezone: "UTC", status: EventStatus.PUBLISHED } });
    const series = await make();
    const other = await make();
    const now = new Date();
    const instance = (seriesId: string, offsetDays: number) =>
      prisma.eventInstance.create({ data: { eventSeriesId: seriesId, startDateTime: new Date(now.getTime() + offsetDays * DAY), endDateTime: new Date(now.getTime() + offsetDays * DAY + HOUR) } });
    const older = await instance(series.id, -14);
    const recent = await instance(series.id, -7);
    const next = await instance(series.id, 7);
    const foreign = await instance(other.id, -7);

    await addGuest({ eventInstanceId: recent.id }, RsvpStatus.CONFIRMED, { checkedInAt: recent.startDateTime });
    await addGuest({ eventInstanceId: recent.id }, RsvpStatus.CONFIRMED);
    await addGuest({ eventInstanceId: recent.id }, RsvpStatus.WAITLISTED);
    await addGuest({ eventInstanceId: older.id }, RsvpStatus.CONFIRMED, { checkedInAt: older.startDateTime });
    await addGuest({ eventInstanceId: next.id }, RsvpStatus.CONFIRMED);
    await addGuest({ eventInstanceId: foreign.id }, RsvpStatus.CONFIRMED, { checkedInAt: foreign.startDateTime });

    const stats = await loadSeriesOccurrenceStats(series.id, now);
    expect(stats.finished.map((row) => [row.id, row.going, row.waitlisted, row.checkedIn])).toEqual([
      [recent.id, 2, 1, 1],
      [older.id, 1, 0, 1],
    ]);
    expect(stats.upcoming.map((row) => [row.id, row.going, row.checkedIn])).toEqual([[next.id, 1, 0]]);
  });
});
