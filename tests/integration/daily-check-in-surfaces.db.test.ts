import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, MembershipRole, RegistrationMode, RsvpStatus } from "@prisma/client";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { commitCheckInProjection, commitUndoCheckInProjection } from "@/lib/checkInMutations";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { findTicketCheckIn, toTicketCheckInState } from "@/lib/ticketCheckInState";
import { getEventReportMetrics } from "@/lib/eventReport";
import { listAttendeesPage } from "@/lib/eventDashboard/attendees";
import { listApiParticipants } from "@/lib/api/v1/events";
import { buildAccountDataExport, loadAccountExportSource } from "@/lib/accountDataExport";
import { deleteRsvpForUser, restoreRsvpForUser } from "@/lib/core/rsvpAdmin";
import { organiserDeleteTeam } from "@/lib/core/teams";
import { generateTeamManageToken, generateTeamToken } from "@/lib/teamToken";
import { GET as exportAttendees } from "@/app/api/exports/events/[eventId]/attendees/route";

/*
 * Per-day check-in (docs/DAILY_CHECK_IN.md) beyond the desk: webhooks, the
 * ticket state, the report, the attendee CSV, the guest list day filter, the
 * machine API, the personal export and undo snapshots. Events without the
 * setting must be unchanged everywhere.
 */

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `daily-surfaces-${suffix}`;
let organisationId = "";
let ownerId = "";
let guestUserId = "";
let sequence = 0;

const DAY1 = "2035-03-06";
const DAY2 = "2035-03-07";
const window = { startDateTime: new Date("2035-03-06T09:00:00Z"), endDateTime: new Date("2035-03-08T18:00:00Z"), timezone: "UTC" };

async function createEvent(options: { daily?: boolean; team?: boolean } = {}) {
  sequence += 1;
  return prisma.event.create({ data: {
    organisationId,
    title: `Surfaces ${sequence}`,
    slug: `surfaces-${suffix}-${sequence}`,
    ...window,
    status: EventStatus.PUBLISHED,
    privacyType: EventPrivacyType.PUBLIC,
    dailyCheckIn: options.daily ?? true,
    registrationMode: options.team ? RegistrationMode.TEAM : RegistrationMode.INDIVIDUAL,
    teamMaxSize: options.team ? 4 : null,
  } });
}

async function register(eventId: string, extra: { userId?: string; teamId?: string } = {}) {
  sequence += 1;
  return prisma.rSVP.create({ data: {
    eventId,
    attendeeKey: extra.userId ? `user:${extra.userId}` : `guest:surfaces-${sequence}-${suffix}@example.test`,
    guestEmail: extra.userId ? null : `surfaces-${sequence}-${suffix}@example.test`,
    guestName: `Guest ${sequence}`,
    userId: extra.userId ?? null,
    teamId: extra.teamId ?? null,
    status: RsvpStatus.CONFIRMED,
  } });
}

const checkIn = (rsvpId: string, day: string | null, at: string) =>
  commitCheckInProjection({ rsvpId, actorUserId: null, source: "online", checkedInAt: new Date(at), force: false, day });

async function deliveries(type: string, rsvpId: string) {
  await flushWebhookEmits();
  const rows = await prisma.webhookDelivery.findMany({ where: { organisationId, eventType: type }, orderBy: { createdAt: "asc" } });
  return rows.map((row) => row.payload as { data: Record<string, unknown> & { registration: { id: string } } }).filter((payload) => payload.data.registration.id === rsvpId);
}

describe.sequential("per-day check-in surfaces", () => {
  beforeAll(async () => {
    ownerId = (await prisma.user.create({ data: { email: `surfaces-owner-${suffix}@example.test`, name: "Owner" } })).id;
    guestUserId = (await prisma.user.create({ data: { email: `surfaces-guest-${suffix}@example.test`, name: "Guest User" } })).id;
    organisationId = (await prisma.organisation.create({ data: { name: `Surfaces ${suffix}`, slug: orgSlug, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } })).id;
    await prisma.webhookEndpoint.create({ data: { organisationId, url: "https://hooks.example.test/in", eventTypes: ["checkin.created", "checkin.undone"], secretEncrypted: "not-used-in-this-test" } });
  });

  afterAll(async () => {
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, guestUserId] } } });
    await prisma.$disconnect();
  });

  it("adds the day to check-in webhooks only for per-day events", async () => {
    const daily = await createEvent();
    const plain = await createEvent({ daily: false });
    const a = await register(daily.id);
    const b = await register(plain.id);
    await checkIn(a.id, DAY2, "2035-03-07T10:00:00Z");
    await checkIn(b.id, null, "2035-03-07T10:00:00Z");
    await commitUndoCheckInProjection({ rsvpId: a.id, actorUserId: null, source: "online", day: DAY2 });
    await commitUndoCheckInProjection({ rsvpId: b.id, actorUserId: null, source: "online" });

    const [dailyCreated] = await deliveries("checkin.created", a.id);
    const [dailyUndone] = await deliveries("checkin.undone", a.id);
    const [plainCreated] = await deliveries("checkin.created", b.id);
    const [plainUndone] = await deliveries("checkin.undone", b.id);
    expect(dailyCreated!.data.day).toEqual({ date: DAY2, number: 2 });
    expect(dailyUndone!.data.day).toEqual({ date: DAY2, number: 2 });
    expect("day" in plainCreated!.data).toBe(false);
    expect("day" in plainUndone!.data).toBe(false);
    expect(Object.keys(plainCreated!.data).sort()).toEqual(["checkedInAt", "event", "registration"]);
  });

  it("reports today's check-in on the ticket and every day's", async () => {
    const event = await createEvent();
    const rsvp = await register(event.id);
    await checkIn(rsvp.id, DAY1, "2035-03-06T10:00:00Z");
    const onDay2 = await findTicketCheckIn(rsvp.checkInToken, new Date("2035-03-07T12:00:00Z"));
    expect(toTicketCheckInState(onDay2!)).toMatchObject({ checkedIn: false, checkedInAt: null, day: { date: DAY2, number: 2 } });
    expect(toTicketCheckInState(onDay2!).days).toEqual([
      { date: DAY1, number: 1, checkedInAt: "2035-03-06T10:00:00.000Z" },
      { date: DAY2, number: 2, checkedInAt: null },
      { date: "2035-03-08", number: 3, checkedInAt: null },
    ]);
    const onDay1 = await findTicketCheckIn(rsvp.checkInToken, new Date("2035-03-06T12:00:00Z"));
    expect(toTicketCheckInState(onDay1!)).toMatchObject({ checkedIn: true, checkedInAt: "2035-03-06T10:00:00.000Z" });

    const plain = await createEvent({ daily: false });
    const other = await register(plain.id);
    await checkIn(other.id, null, "2035-03-06T10:00:00Z");
    expect(toTicketCheckInState((await findTicketCheckIn(other.checkInToken))!)).toStrictEqual({ checkedIn: true, checkedInAt: "2035-03-06T10:00:00.000Z" });
  });

  it("counts each person once in the report and adds per-day metrics", async () => {
    const event = await createEvent();
    const [a, b] = [await register(event.id), await register(event.id)];
    await checkIn(a.id, DAY1, "2035-03-06T10:00:00Z");
    await checkIn(a.id, DAY2, "2035-03-07T10:00:00Z");
    await checkIn(b.id, DAY2, "2035-03-07T11:00:00Z");
    const metrics = await getEventReportMetrics(event.id);
    expect(metrics!.checkedIn).toBe(2);
    expect(metrics!.checkInDays!.map((day) => [day.date, day.checkedIn])).toEqual([[DAY1, 1], [DAY2, 2], ["2035-03-08", 0]]);
    const plain = await getEventReportMetrics((await createEvent({ daily: false })).id);
    expect(plain!.checkInDays).toBeNull();
  });

  it("adds one CSV column per day and filters the guest list by day", async () => {
    const event = await createEvent();
    const [a, b] = [await register(event.id), await register(event.id)];
    await checkIn(a.id, DAY1, "2035-03-06T10:00:00Z");
    await checkIn(b.id, DAY2, "2035-03-07T11:30:00Z");
    identity.id = ownerId;
    const response = await exportAttendees(new Request(`https://events.example.test/api/exports/events/${event.id}/attendees`), { params: Promise.resolve({ eventId: event.id }) });
    const csv = await response.text();
    const [header, ...rows] = csv.trim().split(/\r?\n/);
    expect(header).toContain(`Check-in: Day 1 (${DAY1}),Check-in: Day 2 (${DAY2}),Check-in: Day 3 (2035-03-08)`);
    const rowB = rows.find((row) => row.includes(b.guestEmail!))!;
    expect(rowB).toContain(`,,2035-03-07T11:30:00+00:00,,`);

    // A custom list named like a day column keeps a distinct header.
    await prisma.checkInList.create({ data: { eventId: event.id, name: `Day 2 (${DAY2})` } });
    const withList = await (await exportAttendees(new Request(`https://events.example.test/api/exports/events/${event.id}/attendees`), { params: Promise.resolve({ eventId: event.id }) })).text();
    const listHeader = withList.trim().split(/\r?\n/)[0]!;
    expect(listHeader).toContain(`Check-in: Day 2 (${DAY2}),Check-in: Day 3 (2035-03-08),Check-in: Day 2 (${DAY2}) (list)`);

    const filtered = await exportAttendees(new Request(`https://events.example.test/api/exports/events/${event.id}/attendees?status=checkedIn&day=${DAY1}`), { params: Promise.resolve({ eventId: event.id }) });
    const filteredText = await filtered.text();
    expect(filteredText).toContain(a.guestEmail!);
    expect(filteredText).not.toContain(b.guestEmail!);

    const scope = { kind: "event" as const, eventId: event.id, organisationId };
    const page = await listAttendeesPage(scope, { status: "checkedIn", day: DAY2 }, { origin: "https://events.example.test", teamMode: false });
    expect(page.rows.map((row) => row.id)).toEqual([b.id]);
    expect(page.day).toBe(DAY2);
    expect(page.counts).toMatchObject({ checkedIn: 1, notCheckedIn: 1 });
    expect(page.checkInDays!.map((day) => day.date)).toEqual([DAY1, DAY2, "2035-03-08"]);
    const anyDay = await listAttendeesPage(scope, { status: "checkedIn" }, { origin: "https://events.example.test", teamMode: false });
    expect(anyDay.rows.map((row) => row.id).sort()).toEqual([a.id, b.id].sort());
    expect(anyDay.rows.find((row) => row.id === b.id)!.dayCheckIns).toEqual([{ date: DAY2, number: 2, checkedInAt: "2035-03-07T11:30:00.000Z" }]);
    // A day the event doesn't have is ignored.
    const outside = await listAttendeesPage(scope, { status: "checkedIn", day: "2035-04-01" }, { origin: "https://events.example.test", teamMode: false });
    expect(outside.day).toBeNull();
    expect(outside.rows).toHaveLength(2);

    const plain = await createEvent({ daily: false });
    const plainResponse = await exportAttendees(new Request(`https://events.example.test/api/exports/events/${plain.id}/attendees`), { params: Promise.resolve({ eventId: plain.id }) });
    expect(await plainResponse.text()).not.toContain("Check-in: Day");
    identity.id = "";
  });

  it("lists each participant's days in the machine API and the personal export", async () => {
    const event = await createEvent();
    const rsvp = await register(event.id, { userId: guestUserId });
    await checkIn(rsvp.id, DAY1, "2035-03-06T10:00:00Z");
    await checkIn(rsvp.id, DAY2, "2035-03-07T10:00:00Z");
    const withAttendance = await listApiParticipants(organisationId, event.id, 10, null, "all", true);
    expect(withAttendance!.data[0]).toMatchObject({ checkedInAt: "2035-03-06T10:00:00.000Z", dayCheckIns: [{ date: DAY1 }, { date: DAY2 }] });
    const without = await listApiParticipants(organisationId, event.id, 10, null, "all", false);
    expect("dayCheckIns" in without!.data[0]!).toBe(false);

    const exported = buildAccountDataExport((await loadAccountExportSource(guestUserId))!);
    const registration = (exported as { registrations: Array<Record<string, unknown>> }).registrations.find((entry) => entry.event === event.title)!;
    expect(registration.dayCheckIns).toEqual([
      { day: DAY1, checkedInAt: "2035-03-06T10:00:00.000Z" },
      { day: DAY2, checkedInAt: "2035-03-07T10:00:00.000Z" },
    ]);
  });

  it("restores day check-ins with an undone registration and team", async () => {
    const event = await createEvent();
    const rsvp = await register(event.id);
    await checkIn(rsvp.id, DAY1, "2035-03-06T10:00:00Z");
    await checkIn(rsvp.id, DAY2, "2035-03-07T10:00:00Z");
    const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: rsvp.id });
    expect(removed.ok).toBe(true);
    expect(await prisma.rsvpDayCheckIn.count({ where: { eventId: event.id } })).toBe(0);
    const restored = await restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: removed.ok ? removed.data!.undoId : "" });
    expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true });
    const back = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, checkInToken: rsvp.checkInToken }, include: { dayCheckIns: { orderBy: { day: "asc" } } } });
    expect(back.dayCheckIns.map((row) => row.day.toISOString().slice(0, 10))).toEqual([DAY1, DAY2]);
    expect(back.checkedInAt?.toISOString()).toBe("2035-03-06T10:00:00.000Z");

    const teamEvent = await createEvent({ team: true });
    const team = await prisma.team.create({ data: { eventId: teamEvent.id, name: `Crew ${suffix}`, nameKey: `crew ${suffix}`, status: RsvpStatus.CONFIRMED, joinToken: generateTeamToken(), manageTokenHash: generateTeamManageToken().hash } });
    const leader = await register(teamEvent.id, { teamId: team.id });
    await prisma.team.update({ where: { id: team.id }, data: { leaderRsvpId: leader.id } });
    await checkIn(leader.id, DAY2, "2035-03-07T09:30:00Z");
    const ctx = { userId: ownerId, organisationId, orgSlug, eventId: teamEvent.id, eventSlug: teamEvent.slug };
    const deleted = await organiserDeleteTeam(ctx, team.id);
    expect(deleted.ok).toBe(true);
    const teamRestore = await restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: deleted.ok ? deleted.data!.undoId : "" });
    expect(teamRestore, JSON.stringify(teamRestore)).toMatchObject({ ok: true });
    expect((await prisma.rsvpDayCheckIn.findMany({ where: { rsvpId: leader.id } })).map((row) => row.day.toISOString().slice(0, 10))).toEqual([DAY2]);
  });

  it("restores day check-ins only onto the event's current days", async () => {
    const restore = async (eventId: string, rsvpId: string) => {
      const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId, rsvpId });
      expect(removed.ok).toBe(true);
      return removed.ok ? removed.data!.undoId : "";
    };
    const restoredRow = (eventId: string, checkInToken: string) =>
      prisma.rSVP.findFirstOrThrow({ where: { eventId, checkInToken }, include: { dayCheckIns: { orderBy: { day: "asc" } } } });

    // Dates moved a week later between delete and restore: the old days are dropped and
    // the check-in comes back as one row for the day its time now falls on (clamped).
    const moved = await createEvent();
    const a = await register(moved.id);
    await checkIn(a.id, DAY2, "2035-03-07T10:00:00Z");
    const movedUndo = await restore(moved.id, a.id);
    await prisma.event.update({ where: { id: moved.id }, data: { startDateTime: new Date("2035-03-13T09:00:00Z"), endDateTime: new Date("2035-03-14T18:00:00Z") } });
    expect(await restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: movedUndo })).toMatchObject({ ok: true });
    const backA = await restoredRow(moved.id, a.checkInToken);
    expect(backA.dayCheckIns.map((row) => [row.day.toISOString().slice(0, 10), row.source])).toEqual([["2035-03-13", "enable-backfill"]]);
    expect(backA.checkedInAt?.toISOString()).toBe("2035-03-07T10:00:00.000Z");

    // Switched to per-day after the delete of a whole-event check-in: one backfilled day.
    const switched = await createEvent({ daily: false });
    const b = await register(switched.id);
    await checkIn(b.id, null, "2035-03-07T10:00:00Z");
    const switchedUndo = await restore(switched.id, b.id);
    await prisma.event.update({ where: { id: switched.id }, data: { dailyCheckIn: true } });
    expect(await restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: switchedUndo })).toMatchObject({ ok: true });
    const backB = await restoredRow(switched.id, b.checkInToken);
    expect(backB.dayCheckIns.map((row) => row.day.toISOString().slice(0, 10))).toEqual([DAY2]);

    // Switched off after the delete: no day rows, the whole-event check-in stays.
    const off = await createEvent();
    const c = await register(off.id);
    await checkIn(c.id, DAY1, "2035-03-06T10:00:00Z");
    const offUndo = await restore(off.id, c.id);
    await prisma.event.update({ where: { id: off.id }, data: { dailyCheckIn: false } });
    expect(await restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: offUndo })).toMatchObject({ ok: true });
    const backC = await restoredRow(off.id, c.checkInToken);
    expect(backC.dayCheckIns).toEqual([]);
    expect(backC.checkedInAt?.toISOString()).toBe("2035-03-06T10:00:00.000Z");
  });
});
