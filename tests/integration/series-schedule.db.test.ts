// The production container's zone; the series is in another one, so a value
// parsed in the server's zone instead of the series' is caught on any host.
process.env.TZ = "UTC";

import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let currentUserId: string | null = null;
vi.mock("@/lib/auth", () => ({ auth: async () => (currentUserId ? { user: { id: currentUserId } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { saveScheduleItem, setScheduleDelay } from "@/app/actions/schedule";
import { effectiveSchedule, scheduleForOccurrence } from "@/lib/schedule";
import { zonedDatetimeLocalValue, zonedInputToIso } from "@/lib/timeZone";

/*
 * A recurring series' running order: times are read in the series' time
 * zone (not the server's), shown at the same local times on every
 * occurrence, and a live delay moves only the occurrence it was set for.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `series-schedule-${suffix}`;
const tz = "Asia/Kolkata";
const DAY = 24 * 3_600_000;
let organisationId = "";
let seriesId = "";
let occurrences: { id: string; startDateTime: Date; endDateTime: Date }[] = [];

beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: `series-schedule-owner-${suffix}@example.test`, name: "Owner", emailVerified: new Date() } });
  currentUserId = owner.id;
  const org = await prisma.organisation.create({ data: { name: `Series schedule ${suffix}`, slug: orgSlug } });
  organisationId = org.id;
  await prisma.membership.create({ data: { userId: owner.id, organisationId, role: MembershipRole.OWNER } });
  const series = await prisma.eventSeries.create({ data: { organisationId, title: "Weekly", slug: `series-schedule-${suffix}`, recurrenceRule: "DTSTART:20270105T123000Z\nRRULE:FREQ=WEEKLY;COUNT=4", instanceDurationMs: 7_200_000, timezone: tz, privacyType: EventPrivacyType.PUBLIC, status: EventStatus.PUBLISHED } });
  seriesId = series.id;
  // One occurrence in progress now, one next week; both 18:00 Kolkata time.
  const today = zonedDatetimeLocalValue(new Date(), tz).slice(0, 10);
  const first = new Date(zonedInputToIso(`${today}T00:00`, tz)!);
  await prisma.eventInstance.createMany({ data: [0, 7].map((days) => ({ eventSeriesId: seriesId, startDateTime: new Date(first.getTime() + days * DAY), endDateTime: new Date(first.getTime() + days * DAY + DAY - 60_000) })) });
  occurrences = await prisma.eventInstance.findMany({ where: { eventSeriesId: seriesId }, orderBy: { startDateTime: "asc" } });
});

afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("series running order", () => {
  it("stores times typed by the organiser in the series' time zone", async () => {
    const date = zonedDatetimeLocalValue(occurrences[0]!.startDateTime, tz).slice(0, 10);
    // Exactly what ScheduleManager sends: the raw <input type=datetime-local> values.
    const result = await saveScheduleItem({ organisationSlug: orgSlug, eventSeriesId: seriesId, title: "Welcome", startDateTime: `${date}T18:00`, endDateTime: `${date}T18:30` });
    expect(result).toEqual({ ok: true });
    const second = await saveScheduleItem({ organisationSlug: orgSlug, eventSeriesId: seriesId, title: "Talk", startDateTime: `${date}T18:30`, endDateTime: `${date}T19:30` });
    expect(second).toEqual({ ok: true });
    const item = await prisma.eventScheduleItem.findFirstOrThrow({ where: { eventSeriesId: seriesId, title: "Welcome" } });
    expect(item.startDateTime.toISOString()).toBe(zonedInputToIso(`${date}T18:00`, tz));
  });

  it("refuses an end before the start and a value that isn't a time", async () => {
    expect((await saveScheduleItem({ organisationSlug: orgSlug, eventSeriesId: seriesId, title: "Backwards", startDateTime: "2027-01-05T19:00", endDateTime: "2027-01-05T18:00" })).ok).toBe(false);
    expect((await saveScheduleItem({ organisationSlug: orgSlug, eventSeriesId: seriesId, title: "Garbage", startDateTime: "tomorrow", endDateTime: "2027-01-05T18:00" })).ok).toBe(false);
  });

  it("shows the same local times on the next occurrence, and a delay only on the occurrence it was set for", async () => {
    const welcome = await prisma.eventScheduleItem.findFirstOrThrow({ where: { eventSeriesId: seriesId, title: "Welcome" } });
    expect(await setScheduleDelay({ organisationSlug: orgSlug, eventSeriesId: seriesId, itemId: welcome.id, delayMinutes: 15 })).toEqual({ ok: true });
    const stored = await prisma.eventScheduleItem.findUniqueOrThrow({ where: { id: welcome.id } });
    expect(stored.delayInstanceId).toBe(occurrences[0]!.id);

    const items = await prisma.eventScheduleItem.findMany({ where: { eventSeriesId: seriesId }, orderBy: { sortOrder: "asc" } });
    const starts = occurrences.map((o) => o.startDateTime);
    const today = effectiveSchedule(scheduleForOccurrence(items, occurrences[0]!, starts, tz));
    const nextWeek = effectiveSchedule(scheduleForOccurrence(items, occurrences[1]!, starts, tz));
    const nextDate = zonedDatetimeLocalValue(occurrences[1]!.startDateTime, tz).slice(0, 10);
    expect(nextWeek.map((row) => zonedDatetimeLocalValue(row.effectiveStart, tz))).toEqual([`${nextDate}T18:00`, `${nextDate}T18:30`]);
    expect(today[1]!.cumulativeDelayMinutes).toBe(15);
    expect(nextWeek[1]!.cumulativeDelayMinutes).toBe(0);
  });

  it("refuses a negative delay", async () => {
    const welcome = await prisma.eventScheduleItem.findFirstOrThrow({ where: { eventSeriesId: seriesId, title: "Welcome" } });
    expect((await setScheduleDelay({ organisationSlug: orgSlug, eventSeriesId: seriesId, itemId: welcome.id, delayMinutes: -10 })).ok).toBe(false);
  });
});
