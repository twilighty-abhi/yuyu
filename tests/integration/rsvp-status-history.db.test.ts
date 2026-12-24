import { randomUUID } from "node:crypto";
import { EventEntryMode, EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, Prisma, RegistrationMode, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ "x-real-ip": "203.0.113.74" }),
}));

import { prisma } from "@/lib/db";
import { RSVP_CHANGE_REASONS, setRsvpChangeReason, withRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { approveRsvpForUser, promoteFromWaitlistForUser, reacceptRsvpForUser, rejectRsvpForUser } from "@/lib/core/rsvpLifecycle";
import { addManualRsvpForUser, deleteRsvpForUser, restoreRsvpForUser } from "@/lib/core/rsvpAdmin";
import { respondToAttendanceCheck } from "@/lib/core/attendanceCheck";
import { generateAttendanceToken } from "@/lib/attendanceToken";
import { cancelEventWithManageToken } from "@/lib/core/groupPasses";
import { generatePassManageToken, generateScanCode, generateViewToken } from "@/lib/passTokens";
import { admitWalkInForUser, undoCheckInForUser } from "@/lib/core/checkin";
import { addCrewMemberAsOrganiser } from "@/lib/core/crew";
import { organiserDeleteTeam, transitionTeamStatus } from "@/lib/core/teams";
import { generateTeamManageToken, generateTeamToken } from "@/lib/teamToken";
import { loadStatusHistory } from "@/lib/eventDashboard/statusHistory";

/*
 * Registration status history (docs/ARCHITECTURE.md, "Registration status
 * history"): the rsvp_status_history trigger records every creation, status
 * change and deletion with the reason each code path names; it never blocks
 * or fails a registration write; cascades delete the history with the event
 * instead of failing; and the Analytics loader reads one event's rows only.
 */

const suffix = randomUUID().replaceAll("-", "");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let organisationId = "";
let orgSlug = "";
let ownerId = "";
let sequence = 0;

type History = { rsvpId: string; fromStatus: RsvpStatus | null; toStatus: RsvpStatus | null; reason: string; isCrew: boolean; isWalkIn: boolean; eventId: string | null; eventInstanceId: string | null };

async function historyFor(where: { eventId?: string; rsvpId?: string; eventInstanceId?: string }): Promise<History[]> {
  return prisma.rsvpStatusChange.findMany({
    where,
    orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    select: { rsvpId: true, fromStatus: true, toStatus: true, reason: true, isCrew: true, isWalkIn: true, eventId: true, eventInstanceId: true },
  });
}

const step = (row: History) => [row.fromStatus, row.toStatus, row.reason];

async function makeEvent(options: { capacity?: number | null; privacyType?: EventPrivacyType; start?: Date; end?: Date; registrationMode?: RegistrationMode; organisation?: string; releaseOnDecline?: boolean } = {}) {
  sequence += 1;
  const start = options.start ?? new Date(Date.now() + 10 * DAY);
  return prisma.event.create({
    data: {
      organisationId: options.organisation ?? organisationId,
      title: `History ${sequence}`,
      slug: `history-${sequence}-${suffix}`,
      startDateTime: start,
      endDateTime: options.end ?? new Date(start.getTime() + 4 * HOUR),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: options.privacyType ?? EventPrivacyType.PUBLIC,
      capacity: options.capacity === undefined ? null : options.capacity,
      registrationMode: options.registrationMode ?? RegistrationMode.INDIVIDUAL,
      ...(options.registrationMode === RegistrationMode.TEAM ? { teamMinSize: 1, teamMaxSize: 4 } : {}),
      attendanceCheckReleaseOnDecline: options.releaseOnDecline ?? false,
      page: { create: { isPublished: true } },
    },
  });
}

async function addGuest(target: { eventId?: string; eventInstanceId?: string }, status: RsvpStatus = RsvpStatus.CONFIRMED, extra: Partial<Prisma.RSVPUncheckedCreateInput> = {}) {
  sequence += 1;
  const email = `history-${sequence}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { ...target, status, attendeeKey: `guest:${email}`, guestName: `Guest ${sequence}`, guestEmail: email, ...extra } });
}

beforeAll(async () => {
  orgSlug = `history-${suffix}`;
  const owner = await prisma.user.create({ data: { email: `history-owner-${suffix}@example.test`, name: "History Owner", emailVerified: new Date() } });
  ownerId = owner.id;
  organisationId = (await prisma.organisation.create({ data: { name: `History ${suffix}`, slug: orgSlug, memberships: { create: [{ userId: ownerId, role: MembershipRole.OWNER }] } } })).id;
  identity.id = ownerId;
});

afterAll(async () => {
  if (organisationId) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
    await prisma.event.deleteMany({ where: { organisationId } });
    await prisma.eventGroup.deleteMany({ where: { organisationId } });
    await prisma.eventSeries.deleteMany({ where: { organisationId } });
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
  }
  await prisma.user.deleteMany({ where: { email: { endsWith: `${suffix}@example.test` } } });
  await prisma.$disconnect();
});

describe("the trigger", () => {
  it("records creation, real status changes and deletion, with flags and nothing personal", async () => {
    const event = await makeEvent();
    const rsvp = await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED);
    await prisma.rSVP.update({ where: { id: rsvp.id }, data: { guestName: "Renamed" } });
    await prisma.rSVP.update({ where: { id: rsvp.id }, data: { status: RsvpStatus.WAITLISTED } });
    await prisma.rSVP.update({ where: { id: rsvp.id }, data: { status: RsvpStatus.CONFIRMED } });
    await prisma.rSVP.update({ where: { id: rsvp.id }, data: { checkedInAt: new Date() } });
    await prisma.rSVP.delete({ where: { id: rsvp.id } });

    const rows = await historyFor({ eventId: event.id });
    expect(rows.map(step)).toEqual([
      [null, RsvpStatus.WAITLISTED, "unknown"],
      [RsvpStatus.WAITLISTED, RsvpStatus.CONFIRMED, "unknown"],
      [RsvpStatus.CONFIRMED, null, "unknown"],
    ]);
    expect(rows.every((row) => row.rsvpId === rsvp.id && row.eventInstanceId === null && !row.isCrew && !row.isWalkIn)).toBe(true);

    const columns = await prisma.$queryRaw<Array<{ column_name: string }>>`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'RsvpStatusChange' ORDER BY column_name
    `;
    expect(columns.map((column) => column.column_name)).toEqual(["eventId", "eventInstanceId", "fromStatus", "id", "isCrew", "isWalkIn", "occurredAt", "reason", "rsvpId", "toStatus"]);
  });

  it("takes the reason from the writing transaction only, and falls back to 'unknown' for a bad one", async () => {
    const event = await makeEvent();
    const rsvp = await prisma.$transaction(async (tx) => {
      await setRsvpChangeReason(tx, "register");
      return tx.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:tx-${suffix}@example.test`, guestEmail: `tx-${suffix}@example.test`, status: RsvpStatus.PENDING_APPROVAL } });
    });
    // A later write on the same pool, outside that transaction, carries no reason.
    await prisma.rSVP.update({ where: { id: rsvp.id }, data: { status: RsvpStatus.CONFIRMED } });
    // An unknown or tampered value never fails the write.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('yuyu.rsvp_change_reason', 'drop table', true)::text`;
      await tx.rSVP.update({ where: { id: rsvp.id }, data: { status: RsvpStatus.WAITLISTED } });
    });
    // withRsvpChangeReason puts the caller's reason back.
    await prisma.$transaction(async (tx) => {
      await setRsvpChangeReason(tx, "decline");
      await withRsvpChangeReason(tx, "auto-promote", () => tx.rSVP.update({ where: { id: rsvp.id }, data: { status: RsvpStatus.CONFIRMED } }));
      await tx.rSVP.update({ where: { id: rsvp.id }, data: { status: RsvpStatus.REJECTED } });
    });
    expect((await historyFor({ rsvpId: rsvp.id })).map(step)).toEqual([
      [null, RsvpStatus.PENDING_APPROVAL, "register"],
      [RsvpStatus.PENDING_APPROVAL, RsvpStatus.CONFIRMED, "unknown"],
      [RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED, "unknown"],
      [RsvpStatus.WAITLISTED, RsvpStatus.CONFIRMED, "auto-promote"],
      [RsvpStatus.CONFIRMED, RsvpStatus.REJECTED, "decline"],
    ]);
  });

  it("accepts every reason the application can name", async () => {
    const event = await makeEvent();
    const rsvp = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED);
    const statuses = [RsvpStatus.WAITLISTED, RsvpStatus.CONFIRMED];
    for (const [index, reason] of RSVP_CHANGE_REASONS.entries()) {
      await prisma.$transaction(async (tx) => {
        await setRsvpChangeReason(tx, reason);
        await tx.rSVP.update({ where: { id: rsvp.id }, data: { status: statuses[index % 2]! } });
      });
    }
    const reasons = (await historyFor({ rsvpId: rsvp.id })).slice(1).map((row) => row.reason);
    expect(reasons).toEqual([...RSVP_CHANGE_REASONS]);
  });

  it("never blocks a registration write when the history insert fails", async () => {
    const event = await makeEvent();
    // Make every new history row invalid for the length of this test.
    await prisma.$executeRawUnsafe(`ALTER TABLE "RsvpStatusChange" ADD CONSTRAINT "RsvpStatusChange_test_block" CHECK (false) NOT VALID`);
    try {
      const rsvp = await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED);
      await prisma.rSVP.update({ where: { id: rsvp.id }, data: { status: RsvpStatus.CONFIRMED } });
      const cancelled = await cancelRsvpForUser(null, { checkInToken: rsvp.checkInToken });
      expect(cancelled).toMatchObject({ ok: true });
      expect(await prisma.rSVP.count({ where: { id: rsvp.id } })).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "RsvpStatusChange" DROP CONSTRAINT "RsvpStatusChange_test_block"`);
    }
    expect(await historyFor({ eventId: event.id })).toEqual([]);
    // And it records again afterwards.
    await addGuest({ eventId: event.id });
    expect(await historyFor({ eventId: event.id })).toHaveLength(1);
  });

  it("takes no lock on the event row, so a decline never queues behind a booking", async () => {
    const event = await makeEvent();
    const rsvp = await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => (signalLocked = resolve));
    // Another transaction holds the capacity lock (Event FOR UPDATE), as a booking does.
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE`;
      signalLocked();
      await held;
    }, { timeout: 15_000 });
    await locked;
    try {
      await prisma.$transaction(async (tx) => {
        // A foreign-key check would wait here and give up (inside the trigger, losing the row).
        await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
        await setRsvpChangeReason(tx, "decline");
        await tx.rSVP.update({ where: { id: rsvp.id }, data: { status: RsvpStatus.REJECTED } });
      });
    } finally {
      release();
      await holder;
    }
    expect((await historyFor({ rsvpId: rsvp.id })).map(step)).toEqual([
      [null, RsvpStatus.WAITLISTED, "unknown"],
      [RsvpStatus.WAITLISTED, RsvpStatus.REJECTED, "decline"],
    ]);
  });

  it("deletes with its event, occurrence, series or organisation, and the cascades never fail", async () => {
    const event = await makeEvent();
    await addGuest({ eventId: event.id });
    await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED);
    expect((await historyFor({ eventId: event.id })).length).toBe(2);
    await prisma.event.delete({ where: { id: event.id } });
    expect(await historyFor({ eventId: event.id })).toEqual([]);

    const series = await prisma.eventSeries.create({
      data: { organisationId, title: "History series", slug: `history-series-${suffix}`, recurrenceRule: "FREQ=WEEKLY;COUNT=2", timezone: "UTC", status: EventStatus.PUBLISHED },
    });
    const [first, second] = await Promise.all([1, 2].map((weeks) => prisma.eventInstance.create({ data: { eventSeriesId: series.id, startDateTime: new Date(Date.now() + weeks * 7 * DAY), endDateTime: new Date(Date.now() + weeks * 7 * DAY + HOUR) } })));
    const seriesGuest = await addGuest({ eventInstanceId: first!.id });
    await prisma.rSVP.update({ where: { id: seriesGuest.id }, data: { status: RsvpStatus.WAITLISTED } });
    await addGuest({ eventInstanceId: second!.id });
    expect((await historyFor({ eventInstanceId: first!.id })).map(step)).toEqual([
      [null, RsvpStatus.CONFIRMED, "unknown"],
      [RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED, "unknown"],
    ]);
    await prisma.eventInstance.delete({ where: { id: first!.id } });
    expect(await historyFor({ eventInstanceId: first!.id })).toEqual([]);
    await prisma.eventSeries.delete({ where: { id: series.id } });
    expect(await historyFor({ eventInstanceId: second!.id })).toEqual([]);

    // A whole organisation: events, registrations and their history go in one delete.
    const other = await prisma.organisation.create({ data: { name: `History other ${suffix}`, slug: `history-other-${suffix}` } });
    const otherEvent = await makeEvent({ organisation: other.id });
    await addGuest({ eventId: otherEvent.id });
    await addGuest({ eventId: otherEvent.id }, RsvpStatus.PENDING_APPROVAL);
    await expect(prisma.organisation.delete({ where: { id: other.id } })).resolves.toMatchObject({ id: other.id });
    expect(await historyFor({ eventId: otherEvent.id })).toEqual([]);
  });
});

describe("each path names its reason", () => {
  it("sign-up, guest cancellation and the automatic promotion it causes", async () => {
    const event = await makeEvent({ capacity: 1 });
    const added = await addManualRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, guestEmail: `manual-${suffix}@example.test`, name: "Manual Guest" });
    expect(added).toMatchObject({ ok: true, data: { status: RsvpStatus.CONFIRMED } });
    const waiting = await addManualRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, guestEmail: `manual-wait-${suffix}@example.test`, name: "Waiting Guest" });
    expect(waiting).toMatchObject({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
    const first = await prisma.rSVP.findUniqueOrThrow({ where: { id: added.ok ? added.data!.rsvpId : "" } });

    expect(await cancelRsvpForUser(null, { checkInToken: first.checkInToken })).toMatchObject({ ok: true });

    expect((await historyFor({ eventId: event.id })).map((row) => [row.rsvpId === first.id ? "first" : "second", ...step(row)])).toEqual([
      ["first", null, RsvpStatus.CONFIRMED, "register"],
      ["second", null, RsvpStatus.WAITLISTED, "register"],
      ["first", RsvpStatus.CONFIRMED, null, "guest-cancel"],
      ["second", RsvpStatus.WAITLISTED, RsvpStatus.CONFIRMED, "auto-promote"],
    ]);
  });

  it("organiser removal and Undo", async () => {
    const event = await makeEvent();
    const guest = await addGuest({ eventId: event.id });
    const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: guest.id });
    expect(removed.ok).toBe(true);
    expect(await restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: removed.ok ? removed.data!.undoId : "" })).toMatchObject({ ok: true });
    expect((await historyFor({ eventId: event.id })).map(step)).toEqual([
      [null, RsvpStatus.CONFIRMED, "unknown"],
      [RsvpStatus.CONFIRMED, null, "organiser-remove"],
      [null, RsvpStatus.CONFIRMED, "restore"],
    ]);
  });

  it("approve, decline, re-accept and promote", async () => {
    const event = await makeEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED, capacity: 1 });
    const approved = await addGuest({ eventId: event.id }, RsvpStatus.PENDING_APPROVAL);
    const declined = await addGuest({ eventId: event.id }, RsvpStatus.PENDING_APPROVAL);
    const ref = (rsvpId: string) => ({ organisationSlug: orgSlug, eventId: event.id, rsvpId });
    expect(await approveRsvpForUser(ownerId, ref(approved.id))).toEqual({ ok: true });
    expect(await rejectRsvpForUser(ownerId, ref(declined.id))).toEqual({ ok: true });
    // Full: re-accepting puts them on the waitlist; freeing the place lets an organiser promote them.
    expect(await reacceptRsvpForUser(ownerId, ref(declined.id))).toEqual({ ok: true, data: { status: RsvpStatus.WAITLISTED } });
    await prisma.event.update({ where: { id: event.id }, data: { capacity: 2 } });
    expect(await promoteFromWaitlistForUser(ownerId, ref(declined.id))).toEqual({ ok: true });

    expect((await historyFor({ rsvpId: approved.id })).slice(1).map(step)).toEqual([[RsvpStatus.PENDING_APPROVAL, RsvpStatus.CONFIRMED, "approve"]]);
    expect((await historyFor({ rsvpId: declined.id })).slice(1).map(step)).toEqual([
      [RsvpStatus.PENDING_APPROVAL, RsvpStatus.REJECTED, "decline"],
      [RsvpStatus.REJECTED, RsvpStatus.WAITLISTED, "reaccept"],
      [RsvpStatus.WAITLISTED, RsvpStatus.CONFIRMED, "promote"],
    ]);
  });

  it("the release after 'not coming' to attendance confirmation", async () => {
    const event = await makeEvent({ capacity: 1, releaseOnDecline: true });
    const guest = await addGuest({ eventId: event.id });
    const waiting = await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED);
    const token = generateAttendanceToken();
    await prisma.attendanceCheck.create({ data: { rsvpId: guest.id, eventId: event.id, tokenHash: token.hash, sentAt: new Date() } });
    expect(await respondToAttendanceCheck({ token: token.raw, response: "NOT_ATTENDING" })).toMatchObject({ ok: true, data: { released: true } });
    expect((await historyFor({ rsvpId: guest.id })).at(-1)).toMatchObject({ fromStatus: RsvpStatus.CONFIRMED, toStatus: null, reason: "attendance-decline" });
    expect((await historyFor({ rsvpId: waiting.id })).at(-1)).toMatchObject({ fromStatus: RsvpStatus.WAITLISTED, toStatus: RsvpStatus.CONFIRMED, reason: "auto-promote" });
  });

  it("event-group passes: a booking-link cancellation, a walk-in and its undo", async () => {
    const span = { startDateTime: new Date(Date.now() - DAY), endDateTime: new Date(Date.now() + 3 * DAY), timezone: "UTC" };
    const group = await prisma.eventGroup.create({ data: { organisationId, title: "History fair", slug: `history-fair-${suffix}`, isPublished: true, ...span } });
    sequence += 1;
    const start = new Date(Date.now() + 2 * HOUR);
    const event = await prisma.event.create({
      data: {
        organisationId, title: "History activity", slug: `history-activity-${suffix}`, startDateTime: start, endDateTime: new Date(start.getTime() + 6 * HOUR), timezone: "UTC",
        status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, eventGroupId: group.id, groupRole: EventGroupRole.ACTIVITY, entryMode: EventEntryMode.BOTH, page: { create: { isPublished: true } },
      },
    });
    const manage = generatePassManageToken();
    const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: "Booker", contactEmail: `booker-${suffix}@example.test`, manageTokenHash: manage.hash } });
    const booked = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name: "Booker", scanCode: generateScanCode(), viewToken: generateViewToken() } });
    const bookedRsvp = await prisma.rSVP.create({ data: { eventId: event.id, passId: booked.id, attendeeKey: `pass:${booked.id}`, guestEmail: booking.contactEmail, guestName: "Booker", status: RsvpStatus.CONFIRMED } });
    expect(await cancelEventWithManageToken(manage.raw, { passId: booked.id, eventId: event.id })).toEqual({ ok: true, data: undefined });
    expect((await historyFor({ rsvpId: bookedRsvp.id })).at(-1)).toMatchObject({ toStatus: null, reason: "pass-cancel" });

    const walker = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name: "Walker", scanCode: generateScanCode(), viewToken: generateViewToken(), sortOrder: 1 } });
    const admitted = await admitWalkInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rawInput: walker.scanCode });
    if (!admitted.ok || !admitted.data) throw new Error(`walk-in failed: ${admitted.ok ? "no data" : admitted.error}`);
    expect(await undoCheckInForUser(ownerId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: admitted.data.rsvpId })).toEqual({ ok: true, data: { walkInRemoved: true } });
    expect((await historyFor({ rsvpId: admitted.data.rsvpId })).map((row) => [...step(row), row.isWalkIn])).toEqual([
      [null, RsvpStatus.CONFIRMED, "walk-in", true],
      [RsvpStatus.CONFIRMED, null, "walk-in-undo", true],
    ]);
  });

  it("a registration converted to a crew ticket", async () => {
    const event = await makeEvent({ capacity: 1 });
    await addGuest({ eventId: event.id });
    const email = `crew-convert-${suffix}@example.test`;
    const waiting = await prisma.rSVP.create({ data: { eventId: event.id, status: RsvpStatus.WAITLISTED, attendeeKey: `guest:${email}`, guestEmail: email, guestName: "Crew Person" } });
    expect(await addCrewMemberAsOrganiser({ organisationId, eventId: event.id, actorUserId: ownerId }, { name: "Crew Person", email })).toMatchObject({ ok: true });
    expect((await historyFor({ rsvpId: waiting.id })).at(-1)).toMatchObject({ fromStatus: RsvpStatus.WAITLISTED, toStatus: RsvpStatus.CONFIRMED, reason: "crew", isCrew: true });
  });

  it("team transitions, deletion, and the automatic promotion of a waiting unit", async () => {
    const event = await makeEvent({ registrationMode: RegistrationMode.TEAM, capacity: 1 });
    const ctx = { userId: ownerId, organisationId, orgSlug, eventId: event.id, eventSlug: event.slug };
    const makeTeam = (name: string, status: RsvpStatus) =>
      prisma.team.create({ data: { eventId: event.id, name, nameKey: `${name.toLowerCase()}-${suffix}`, status, joinToken: generateTeamToken(), manageTokenHash: generateTeamManageToken().hash } });
    const red = await makeTeam("Red", RsvpStatus.PENDING_APPROVAL);
    const redMembers = [await addGuest({ eventId: event.id }, RsvpStatus.PENDING_APPROVAL, { teamId: red.id }), await addGuest({ eventId: event.id }, RsvpStatus.PENDING_APPROVAL, { teamId: red.id })];
    expect(await transitionTeamStatus(ctx, red.id, "approve")).toEqual({ ok: true, data: { status: RsvpStatus.CONFIRMED } });
    for (const member of redMembers) expect((await historyFor({ rsvpId: member.id })).at(-1)).toMatchObject({ fromStatus: RsvpStatus.PENDING_APPROVAL, toStatus: RsvpStatus.CONFIRMED, reason: "approve" });

    const solo = await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED);
    expect(await organiserDeleteTeam(ctx, red.id)).toMatchObject({ ok: true });
    for (const member of redMembers) expect((await historyFor({ rsvpId: member.id })).at(-1)).toMatchObject({ toStatus: null, reason: "organiser-remove" });
    expect((await historyFor({ rsvpId: solo.id })).at(-1)).toMatchObject({ fromStatus: RsvpStatus.WAITLISTED, toStatus: RsvpStatus.CONFIRMED, reason: "auto-promote" });
  });
});

describe("concurrency", () => {
  it("two cancellations of one registration record one deletion", async () => {
    const event = await makeEvent();
    const guest = await addGuest({ eventId: event.id });
    const results = await Promise.all([cancelRsvpForUser(null, { checkInToken: guest.checkInToken }), cancelRsvpForUser(null, { checkInToken: guest.checkInToken })]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect((await historyFor({ rsvpId: guest.id })).map(step)).toEqual([
      [null, RsvpStatus.CONFIRMED, "unknown"],
      [RsvpStatus.CONFIRMED, null, "guest-cancel"],
    ]);
  });

  it("two guests cancelling at once promote each waiting person once", async () => {
    const event = await makeEvent({ capacity: 2 });
    const [a, b] = [await addGuest({ eventId: event.id }), await addGuest({ eventId: event.id })];
    const [w1, w2, w3] = [await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED), await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED), await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED)];
    const results = await Promise.all([cancelRsvpForUser(null, { checkInToken: a!.checkInToken }), cancelRsvpForUser(null, { checkInToken: b!.checkInToken })]);
    expect(results.every((result) => result.ok)).toBe(true);
    const rows = await historyFor({ eventId: event.id });
    expect(rows.filter((row) => row.reason === "guest-cancel")).toHaveLength(2);
    const promotions = rows.filter((row) => row.reason === "auto-promote");
    expect(promotions.map((row) => row.rsvpId).sort()).toEqual([w1!.id, w2!.id].sort());
    expect(rows.some((row) => row.rsvpId === w3!.id && row.reason === "auto-promote")).toBe(false);
  });
});

describe("loadStatusHistory", () => {
  it("returns null before anything was recorded", async () => {
    const event = await makeEvent();
    expect(await loadStatusHistory(event, new Date())).toBeNull();
  });

  it("counts sign-ups, cancellations by reason and timing, the waitlist, approvals and no-shows for one event only", async () => {
    const start = new Date(Date.now() - 6 * HOUR);
    const event = await makeEvent({ start, end: new Date(start.getTime() + 3 * HOUR) });
    const other = await prisma.organisation.create({ data: { name: `History rival ${suffix}`, slug: `history-rival-${suffix}` } });
    try {
      const rivalEvent = await makeEvent({ organisation: other.id, start, end: new Date(start.getTime() + 3 * HOUR) });
      const at = (offset: number) => new Date(start.getTime() + offset);

      const reasonTx = async (reason: Parameters<typeof setRsvpChangeReason>[1], write: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        prisma.$transaction(async (tx) => {
          await setRsvpChangeReason(tx, reason);
          await write(tx);
        });

      // Seven sign-ups; one made before recording began (its history is removed below).
      const came = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { checkedInAt: at(10 * 60_000) });
      const noShow = await addGuest({ eventId: event.id });
      const promoted = await addGuest({ eventId: event.id }, RsvpStatus.WAITLISTED);
      const approved = await addGuest({ eventId: event.id }, RsvpStatus.PENDING_APPROVAL);
      const stillPending = await addGuest({ eventId: event.id }, RsvpStatus.PENDING_APPROVAL);
      const guestCancel = await addGuest({ eventId: event.id });
      const removed = await addGuest({ eventId: event.id });
      const legacy = await addGuest({ eventId: event.id });
      const crew = await addGuest({ eventId: event.id }, RsvpStatus.CONFIRMED, { isCrew: true });
      await prisma.rsvpStatusChange.deleteMany({ where: { rsvpId: legacy.id } });

      await reasonTx("auto-promote", (tx) => tx.rSVP.update({ where: { id: promoted.id }, data: { status: RsvpStatus.CONFIRMED } }));
      await reasonTx("approve", (tx) => tx.rSVP.update({ where: { id: approved.id }, data: { status: RsvpStatus.CONFIRMED } }));
      await reasonTx("guest-cancel", (tx) => tx.rSVP.delete({ where: { id: guestCancel.id } }));
      await reasonTx("organiser-remove", (tx) => tx.rSVP.delete({ where: { id: removed.id } }));
      await prisma.rSVP.delete({ where: { id: crew.id } });

      // Place the changes in time: sign-ups 20 days out, the promotion 2 days
      // later, the approval 6 hours after its request, the guest's
      // cancellation 2 days before the start and the removal after it.
      await prisma.rsvpStatusChange.updateMany({ where: { eventId: event.id, fromStatus: null }, data: { occurredAt: at(-20 * DAY) } });
      await prisma.rsvpStatusChange.updateMany({ where: { rsvpId: promoted.id, toStatus: RsvpStatus.CONFIRMED }, data: { occurredAt: at(-18 * DAY) } });
      await prisma.rsvpStatusChange.updateMany({ where: { rsvpId: approved.id, toStatus: RsvpStatus.CONFIRMED }, data: { occurredAt: at(-20 * DAY + 6 * HOUR) } });
      await prisma.rsvpStatusChange.updateMany({ where: { rsvpId: guestCancel.id, toStatus: null }, data: { occurredAt: at(-2 * DAY) } });
      await prisma.rsvpStatusChange.updateMany({ where: { rsvpId: removed.id, toStatus: null }, data: { occurredAt: at(HOUR) } });

      // Another organisation's event with its own history must not leak in.
      const rival = await addGuest({ eventId: rivalEvent.id }, RsvpStatus.WAITLISTED);
      await reasonTx("guest-cancel", (tx) => tx.rSVP.delete({ where: { id: rival.id } }));

      const summary = await loadStatusHistory(event, new Date());
      expect(summary).not.toBeNull();
      expect(summary!.days.reduce((sum, day) => sum + day.signUps, 0)).toBe(7);
      expect(summary!.days.reduce((sum, day) => sum + day.removed, 0)).toBe(2);
      expect(summary!.current).toBe(6);
      expect(summary!.untracked).toBe(1);
      expect(summary!.cancellations.map((row) => [row.reason, row.bucket, row.count]).sort()).toEqual([
        ["guest-cancel", "1-2", 1],
        ["organiser-remove", "after-start", 1],
      ]);
      expect(summary!.waitlist).toMatchObject({ joined: 1, promoted: 1, autoPromoted: 1, left: 0, waitingNow: 0 });
      expect(summary!.waitlist.medianWaitSeconds).toBeCloseTo(2 * 86_400, 0);
      expect(summary!.approvals).toMatchObject({ requests: 2, approved: 1, declined: 0, withdrawn: 0, pendingNow: 1 });
      expect(summary!.approvals.medianDecisionSeconds).toBeCloseTo(6 * 3_600, 0);
      expect(summary!.approvals.oldestPendingSeconds).toBeGreaterThanOrEqual(0);
      // Ended: came, noShow, promoted, approved and legacy hold a place; one came.
      expect(summary!.noShows).toEqual({ confirmed: 5, noShows: 4, fromWaitlist: { confirmed: 1, noShows: 1 }, approved: { confirmed: 1, noShows: 1 } });
      expect(stillPending.status).toBe(RsvpStatus.PENDING_APPROVAL);
      expect(came.checkedInAt).not.toBeNull();
      expect(noShow.id).toBeTruthy();

      // The rival event sees only its own rows.
      const rivalSummary = await loadStatusHistory(rivalEvent, new Date());
      expect(rivalSummary!.days.reduce((sum, day) => sum + day.signUps, 0)).toBe(1);
      expect(rivalSummary!.cancellations).toEqual([expect.objectContaining({ reason: "guest-cancel", count: 1 })]);
      expect(rivalSummary!.waitlist).toMatchObject({ joined: 1, left: 1 });
    } finally {
      await prisma.organisation.delete({ where: { id: other.id } });
    }
  });
});
