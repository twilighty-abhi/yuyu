import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";

// Per-day check-in through the offline roster/sync and the mobile API
// (docs/DAILY_CHECK_IN.md, mobile contract 1.1.0).
process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": `198.51.100.${Math.floor(Math.random() * 250)}` }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/ticketCheckInEvents", () => ({ publishTicketCheckedIn: vi.fn() }));

import { prisma } from "@/lib/db";
import { currentCheckInDay, eventCheckInDays } from "@/lib/checkInDays";
import { downloadOfflineCheckInRosterForUser, OFFLINE_CHECK_IN_UNDONE_LATER, syncOfflineCheckInsForUser, undoCheckInForUser } from "@/lib/core/checkin";
import { POST as login } from "@/app/api/mobile/v1/auth/login/route";
import { GET as eventDetail } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/route";
import { GET as guestList } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/guests/route";
import { POST as checkIn } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/route";
import { GET as stats } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/stats/route";
import { GET as roster } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/roster/route";
import { POST as sync } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/sync/route";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const PASSWORD = "correct horse battery staple";
const orgSlug = `daily-mob-${suffix}`;
const ownerEmail = `daily-owner-${suffix}@example.test`;
const ids = { org: "", owner: "", daily: "", plain: "", ada: "", ben: "", cy: "", plainGuest: "" };
let token = "";
// A three-day event anchored on UTC calendar days (yesterday, today, tomorrow) so that days[1]
// is always today and days[2] always a future day, whatever the hour the suite runs at.
const now = new Date();
const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
// A scan time `ms` before now, but never before today's start, so "today" stays today.
const recent = (ms: number) => new Date(Math.max(now.getTime() - ms, todayStart));
const dailyEvent = {
  startDateTime: new Date(todayStart - 23 * 60 * 60_000),
  endDateTime: new Date(todayStart + 47 * 60 * 60_000),
  timezone: "UTC",
  checkInDayStartMinute: 0,
};
const days = eventCheckInDays(dailyEvent);

function post(path: string, body: unknown) {
  return new Request(`https://yuyu.test${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
}
function get(path: string) {
  return new Request(`https://yuyu.test${path}`, { headers: { authorization: `Bearer ${token}` } });
}
const at = (eventId: string) => ({ params: Promise.resolve({ orgSlug, eventId }) });
const base = (eventId: string) => `/api/mobile/v1/orgs/${orgSlug}/events/${eventId}`;

async function guest(eventId: string, name: string) {
  const rsvp = await prisma.rSVP.create({
    data: { eventId, guestName: name, guestEmail: `${name.toLowerCase()}-${suffix}@example.test`, attendeeKey: `guest:${name.toLowerCase()}-${suffix}@example.test`, status: RsvpStatus.CONFIRMED },
  });
  return rsvp.id;
}

beforeAll(async () => {
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "Daily Owner", emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) } });
  ids.owner = owner.id;
  const org = await prisma.organisation.create({ data: { name: "Daily Mobile", slug: orgSlug, memberships: { create: { userId: owner.id, role: "OWNER" } } } });
  ids.org = org.id;
  const common = { organisationId: org.id, status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } } };
  ids.daily = (await prisma.event.create({ data: { ...common, title: "Three-day fest", slug: `fest-${suffix}`, ...dailyEvent, dailyCheckIn: true } })).id;
  ids.plain = (await prisma.event.create({ data: { ...common, title: "One evening", slug: `evening-${suffix}`, startDateTime: new Date(now.getTime() - 60 * 60_000), endDateTime: new Date(now.getTime() + 60 * 60_000), timezone: "UTC" } })).id;
  ids.ada = await guest(ids.daily, "Ada");
  ids.ben = await guest(ids.daily, "Ben");
  ids.cy = await guest(ids.daily, "Cy");
  ids.plainGuest = await guest(ids.plain, "Dee");
  const response = await login(new Request("https://yuyu.test/api/mobile/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: ownerEmail, password: PASSWORD, deviceName: "Gate phone", platform: "android" }) }), { params: Promise.resolve({}) });
  expect(response.status).toBe(200);
  token = (await response.json()).data.accessToken;
});

afterAll(async () => {
  if (ids.org) await prisma.organisation.deleteMany({ where: { id: ids.org } });
  if (ids.owner) await prisma.user.deleteMany({ where: { id: ids.owner } });
  await prisma.$disconnect();
});

describe("per-day offline sync", () => {
  it("has at least three event days", () => {
    expect(days.length).toBe(3);
  });

  it("syncs one person on two days in one batch, de-duplicates per day, and derives a missing day", async () => {
    const scannedAt = recent(60 * 60_000).toISOString();
    const result = await syncOfflineCheckInsForUser(ids.owner, {
      organisationSlug: orgSlug,
      eventId: ids.daily,
      checkIns: [
        { rsvpId: ids.ada, clientMutationId: "m-ada-day-1", checkedInAt: scannedAt, day: days[0]!.date },
        { rsvpId: ids.ada, clientMutationId: "m-ada-day-2", checkedInAt: scannedAt, day: days[1]!.date },
        { rsvpId: ids.ada, clientMutationId: "m-ada-day-2b", checkedInAt: scannedAt, day: days[1]!.date },
        { rsvpId: ids.ben, clientMutationId: "m-ben-noday", checkedInAt: scannedAt },
        { rsvpId: ids.cy, clientMutationId: "m-cy-badday", checkedInAt: scannedAt, day: "2001-01-01" },
      ],
    });
    expect(result.ok).toBe(true);
    const data = result.ok ? result.data! : null;
    expect(data!.completedMutationIds.sort()).toEqual(["m-ada-day-1", "m-ada-day-2", "m-ben-noday"].sort());
    expect(data!.failed).toEqual([
      { rsvpId: ids.ada, clientMutationId: "m-ada-day-2b", day: days[1]!.date, error: "Duplicate offline check-in entry." },
      { rsvpId: ids.cy, clientMutationId: "m-cy-badday", day: "2001-01-01", error: "Pick a day of this event." },
    ]);
    const rows = await prisma.rsvpDayCheckIn.findMany({ where: { eventId: ids.daily }, select: { rsvpId: true, day: true, source: true }, orderBy: [{ rsvpId: "asc" }, { day: "asc" }] });
    const derived = currentCheckInDay(dailyEvent, new Date(scannedAt)).date;
    expect(rows.map((row) => [row.rsvpId, row.day.toISOString().slice(0, 10), row.source]).sort()).toEqual([
      [ids.ada, days[0]!.date, "offline-sync"],
      [ids.ada, days[1]!.date, "offline-sync"],
      [ids.ben, derived, "offline-sync"],
    ].sort());
    // Syncing day 1 again is "already checked in" and still completes the entry.
    const again = await syncOfflineCheckInsForUser(ids.owner, { organisationSlug: orgSlug, eventId: ids.daily, checkIns: [{ rsvpId: ids.ada, clientMutationId: "m-ada-day-1-again", checkedInAt: scannedAt, day: days[0]!.date }] });
    expect(again.ok && again.data).toMatchObject({ syncedIds: [], alreadyCheckedInIds: [ids.ada], completedMutationIds: ["m-ada-day-1-again"] });
  });

  it("builds a per-day roster: days, today's checkedInAt, and every day's check-ins", async () => {
    const result = await downloadOfflineCheckInRosterForUser(ids.owner, { organisationSlug: orgSlug, eventId: ids.daily });
    expect(result.ok).toBe(true);
    const data = result.ok ? result.data! : null;
    const today = currentCheckInDay(dailyEvent).date;
    expect(data).toMatchObject({ dailyCheckIn: true, rosterDay: today, timezone: "UTC", checkInDayStartMinute: 0 });
    expect(data!.checkInDays!.map((day) => day.date)).toEqual(days.map((day) => day.date));
    const ada = data!.rows.find((row) => row.rsvpId === ids.ada)!;
    expect(Object.keys(ada.dayCheckIns!).sort()).toEqual([days[0]!.date, days[1]!.date]);
    expect(ada.checkedInAt).toBe(ada.dayCheckIns![today] ?? null);
    expect(data!.rows.find((row) => row.rsvpId === ids.cy)!.dayCheckIns).toEqual({});
  });

  it("keeps the roster and sync for other events as they were", async () => {
    const plainRoster = await downloadOfflineCheckInRosterForUser(ids.owner, { organisationSlug: orgSlug, eventId: ids.plain });
    expect(plainRoster.ok && plainRoster.data).not.toHaveProperty("dailyCheckIn");
    expect(plainRoster.ok && plainRoster.data!.rows[0]).not.toHaveProperty("dayCheckIns");
    const response = await sync(post(`${base(ids.plain)}/check-in/sync`, { checkIns: [{ rsvpId: ids.plainGuest, checkedInAt: recent(60_000).toISOString(), day: days[0]!.date }] }), at(ids.plain));
    expect(response.status).toBe(200);
    // The 1.0.0 shape: no completedMutationIds, and the day is ignored.
    expect((await response.json()).data).toEqual({ syncedIds: [ids.plainGuest], alreadyCheckedInIds: [], failed: [] });
    expect(await prisma.rsvpDayCheckIn.count({ where: { eventId: ids.plain } })).toBe(0);
  });
});

describe("mobile API per-day fields", () => {
  it("shows the days on the event detail only for per-day events", async () => {
    const daily = await (await eventDetail(get(base(ids.daily)), at(ids.daily))).json();
    expect(daily.data.event).toMatchObject({ dailyCheckIn: true });
    expect(daily.data.event.checkInDays.map((day: { date: string }) => day.date)).toEqual(days.map((day) => day.date));
    const plain = await (await eventDetail(get(base(ids.plain)), at(ids.plain))).json();
    expect(plain.data.event).not.toHaveProperty("dailyCheckIn");
    expect(plain.data.event).not.toHaveProperty("checkInDays");
  });

  it("serves the per-day roster and sync shapes", async () => {
    const response = await roster(get(`${base(ids.daily)}/check-in/roster`), at(ids.daily));
    const body = await response.json();
    expect(body.data).toMatchObject({ dailyCheckIn: true, rosterDay: currentCheckInDay(dailyEvent).date });
    const adaRow = body.data.rows.find((row: { rsvpId: string }) => row.rsvpId === ids.ada);
    expect(adaRow.dayCheckIns).toHaveProperty(days[0]!.date);
    // The first entry on any day, while `checkedInAt` is the check-in on rosterDay.
    expect(adaRow.firstCheckedInAt).toBe(Object.values(adaRow.dayCheckIns as Record<string, string>).sort()[0]);
    const synced = await sync(post(`${base(ids.daily)}/check-in/sync`, { checkIns: [{ rsvpId: ids.cy, checkedInAt: recent(60_000).toISOString(), day: days[0]!.date, clientMutationId: "m-cy-day-1" }] }), at(ids.daily));
    expect((await synced.json()).data).toEqual({ syncedIds: [ids.cy], alreadyCheckedInIds: [], failed: [], completedMutationIds: ["m-cy-day-1"] });
  });

  it("filters guests by day and adds dayCheckIns", async () => {
    const day1 = await (await guestList(get(`${base(ids.daily)}/guests?checkedIn=yes&day=${days[0]!.date}`), at(ids.daily))).json();
    expect(day1.data.guests.map((row: { rsvpId: string }) => row.rsvpId).sort()).toEqual([ids.ada, ids.cy].sort());
    const notDay2 = await (await guestList(get(`${base(ids.daily)}/guests?checkedIn=no&day=${days[1]!.date}`), at(ids.daily))).json();
    expect(notDay2.data.guests.map((row: { rsvpId: string }) => row.rsvpId)).not.toContain(ids.ada);
    expect(day1.data.guests.find((row: { rsvpId: string }) => row.rsvpId === ids.ada).dayCheckIns).toHaveProperty(days[1]!.date);
    const badDay = await guestList(get(`${base(ids.daily)}/guests?checkedIn=yes&day=2001-01-01`), at(ids.daily));
    expect(badDay.status).toBe(400);
    const plain = await (await guestList(get(`${base(ids.plain)}/guests`), at(ids.plain))).json();
    expect(plain.data.guests[0]).not.toHaveProperty("dayCheckIns");
  });

  it("reports today's, any-day and per-day stats", async () => {
    const body = await (await stats(get(`${base(ids.daily)}/check-in/stats`), at(ids.daily))).json();
    const today = currentCheckInDay(dailyEvent);
    const perDay = await prisma.rsvpDayCheckIn.groupBy({ by: ["day"], where: { eventId: ids.daily }, _count: { _all: true } });
    const count = (date: string) => perDay.find((row) => row.day.toISOString().slice(0, 10) === date)?._count._all ?? 0;
    expect(body.data.checkInDay.date).toBe(today.date);
    expect(body.data.checkedIn).toBe(count(today.date));
    expect(body.data.checkedInAnyDay).toBe(await prisma.rSVP.count({ where: { eventId: ids.daily, checkedInAt: { not: null } } }));
    expect(body.data.days.map((day: { date: string; checkedIn: number }) => [day.date, day.checkedIn])).toEqual(days.map((day) => [day.date, count(day.date)]));
    const plain = await (await stats(get(`${base(ids.plain)}/check-in/stats`), at(ids.plain))).json();
    expect(Object.keys(plain.data).sort()).toEqual(["checkedIn", "confirmed", "recent"]);
  });

  it("checks a guest in on a chosen day and answers for that day", async () => {
    const future = await checkIn(post(`${base(ids.daily)}/check-in`, { rsvpId: ids.cy, day: days[2]!.date }), at(ids.daily));
    expect(future.status).toBe(409);
    expect((await future.json()).error).toMatchObject({ code: "CONFLICT", message: "You can't check in for a future day." });
    const response = await checkIn(post(`${base(ids.daily)}/check-in`, { rsvpId: ids.cy, day: days[1]!.date }), at(ids.daily));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject({ rsvpId: ids.cy, alreadyCheckedIn: false, checkInDay: { date: days[1]!.date, number: 2 } });
    expect(body.data.firstCheckedInAt).toEqual(expect.any(String));
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: ids.cy } })).toBe(2);
    const refused = await checkIn(post(`${base(ids.daily)}/check-in`, { rsvpId: ids.cy, day: "2001-01-01" }), at(ids.daily));
    expect(refused.status).toBeGreaterThanOrEqual(400);
  });

  it("refuses an offline check-in queued for a day after its scan", async () => {
    const result = await syncOfflineCheckInsForUser(ids.owner, {
      organisationSlug: orgSlug,
      eventId: ids.daily,
      checkIns: [{ rsvpId: ids.cy, clientMutationId: "m-cy-future", checkedInAt: recent(60_000).toISOString(), day: days[2]!.date }],
    });
    expect(result.ok && result.data!.failed).toEqual([{ rsvpId: ids.cy, clientMutationId: "m-cy-future", day: days[2]!.date, error: "You can't check in for a future day." }]);
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: ids.cy, day: new Date(`${days[2]!.date}T00:00:00Z`) } })).toBe(0);
  });
  it("keeps an offline check-in undone after its scan queued in the app, with the reason, while the web desk settles it", async () => {
    const eve = await guest(ids.daily, `Eve${suffix.slice(0, 4)}`);
    const today = currentCheckInDay(dailyEvent).date;
    const item = (id: string) => ({ rsvpId: eve, checkedInAt: recent(60_000).toISOString(), day: today, clientMutationId: id });
    const first = await (await sync(post(`${base(ids.daily)}/check-in/sync`, { checkIns: [item("m-eve-0001")] }), at(ids.daily))).json();
    expect(first).toMatchObject({ ok: true, data: { syncedIds: [eve] } });
    expect(await undoCheckInForUser(ids.owner, { organisationSlug: orgSlug, eventId: ids.daily, rsvpId: eve, day: today })).toMatchObject({ ok: true });
    // The app: in `failed` with the reason, not in `completedMutationIds`, so it stays queued (contract 1.1.0).
    const again = await (await sync(post(`${base(ids.daily)}/check-in/sync`, { checkIns: [item("m-eve-0001")] }), at(ids.daily))).json();
    expect(again.data).toEqual({ syncedIds: [], alreadyCheckedInIds: [], failed: [{ rsvpId: eve, clientMutationId: "m-eve-0001", day: today, error: OFFLINE_CHECK_IN_UNDONE_LATER }], completedMutationIds: [] });
    // The web desk (the core): settled as well, so it leaves the browser's queue.
    const web = await syncOfflineCheckInsForUser(ids.owner, { organisationSlug: orgSlug, eventId: ids.daily, checkIns: [item("m-eve-0001")] });
    expect(web.ok && web.data!.completedMutationIds).toEqual(["m-eve-0001"]);
    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: eve } })).toBe(0);

    // An event without per-day check-in keeps the 1.0.0 shape.
    const plainGuest = await guest(ids.plain, `Fay${suffix.slice(0, 4)}`);
    const plainItem = { rsvpId: plainGuest, checkedInAt: recent(60_000).toISOString(), clientMutationId: "m-fay-0001" };
    await sync(post(`${base(ids.plain)}/check-in/sync`, { checkIns: [plainItem] }), at(ids.plain));
    expect(await undoCheckInForUser(ids.owner, { organisationSlug: orgSlug, eventId: ids.plain, rsvpId: plainGuest })).toMatchObject({ ok: true });
    const plainAgain = await (await sync(post(`${base(ids.plain)}/check-in/sync`, { checkIns: [plainItem] }), at(ids.plain))).json();
    expect(plainAgain.data).toEqual({ syncedIds: [], alreadyCheckedInIds: [], failed: [{ rsvpId: plainGuest, error: OFFLINE_CHECK_IN_UNDONE_LATER }] });
  });
});
