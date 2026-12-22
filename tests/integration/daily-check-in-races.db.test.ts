import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { CheckInSettingsChangedError, commitCheckInProjection, commitUndoCheckInProjection } from "@/lib/checkInMutations";
import { eventDayCheckInGuard, setDailyCheckInForUser } from "@/lib/core/checkInDays";

/*
 * Per-day check-in against concurrent setting and date changes
 * (docs/DAILY_CHECK_IN.md). A scan resolves its day before its transaction;
 * the commit re-reads the event's mode under FOR SHARE, so a scan that waited
 * behind a setting change sees "settings-changed" instead of writing a day
 * row the setting no longer allows (or a whole-event check-in with no day).
 */

const suffix = randomUUID().replaceAll("-", "");
let organisationId = "";
let ownerId = "";
let sequence = 0;

const DAY1 = "2035-03-06";
const DAY2 = "2035-03-07";
const window = { startDateTime: new Date("2035-03-06T09:00:00Z"), endDateTime: new Date("2035-03-07T18:00:00Z"), timezone: "UTC" };

async function createEvent(dailyCheckIn: boolean) {
  sequence += 1;
  return prisma.event.create({ data: {
    organisationId,
    title: `Race ${sequence}`,
    slug: `race-${suffix}-${sequence}`,
    ...window,
    status: EventStatus.PUBLISHED,
    privacyType: EventPrivacyType.PUBLIC,
    dailyCheckIn,
  } });
}

async function register(eventId: string) {
  sequence += 1;
  return prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:race-${sequence}-${suffix}@example.test`, guestEmail: `race-${sequence}-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });
}

const scan = (rsvpId: string, day: string | null, at = "2035-03-07T10:00:00Z") =>
  commitCheckInProjection({ rsvpId, actorUserId: null, source: "online", checkedInAt: new Date(at), force: false, day });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `change` inside a transaction that holds the Event row FOR UPDATE,
 * starts `racer` while the lock is held, and lets it finish after commit.
 */
async function whileLocked<T>(eventId: string, racer: () => Promise<T>, change: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<void>): Promise<T> {
  let pending: Promise<T> | undefined;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
    pending = racer();
    await pause(250);
    await change(tx);
  }, { timeout: 10_000 });
  return pending!;
}

describe.sequential("per-day check-in races", () => {
  beforeAll(async () => {
    ownerId = (await prisma.user.create({ data: { email: `race-owner-${suffix}@example.test`, name: "Owner" } })).id;
    organisationId = (await prisma.organisation.create({ data: {
      name: `Race ${suffix}`,
      slug: `race-${suffix}`,
      memberships: { create: [{ userId: ownerId, role: MembershipRole.OWNER }] },
    } })).id;
  });

  afterAll(async () => {
    await prisma.organisation.deleteMany({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it("refuses a Day 2 scan that waited behind turning per-day check-in off", async () => {
    const event = await createEvent(true);
    const rsvp = await register(event.id);
    const result = await whileLocked(event.id, () => scan(rsvp.id, DAY2), async (tx) => {
      await tx.rsvpDayCheckIn.deleteMany({ where: { eventId: event.id } });
      await tx.event.update({ where: { id: event.id }, data: { dailyCheckIn: false } });
    });
    expect(result).toEqual({ state: "settings-changed" });
    expect(await prisma.rsvpDayCheckIn.count({ where: { eventId: event.id } })).toBe(0);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt).toBeNull();
  });

  it("refuses a whole-event scan that waited behind turning per-day check-in on", async () => {
    const event = await createEvent(false);
    const rsvp = await register(event.id);
    const result = await whileLocked(event.id, () => scan(rsvp.id, null), async (tx) => {
      await tx.event.update({ where: { id: event.id }, data: { dailyCheckIn: true } });
    });
    expect(result).toEqual({ state: "settings-changed" });
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).checkedInAt).toBeNull();
  });

  it("refuses a scan for a day a date edit removed while it waited", async () => {
    const event = await createEvent(true);
    const rsvp = await register(event.id);
    const result = await whileLocked(event.id, () => scan(rsvp.id, DAY2), async (tx) => {
      const next = { startDateTime: new Date("2035-03-06T09:00:00Z"), endDateTime: new Date("2035-03-06T18:00:00Z"), timezone: "UTC" };
      const guard = await eventDayCheckInGuard(tx, event.id, next);
      expect(guard).toEqual({ ok: true, turnOff: true });
      await tx.event.update({ where: { id: event.id }, data: { ...next, dailyCheckIn: false } });
    });
    expect(result).toEqual({ state: "settings-changed" });
    expect(await prisma.rsvpDayCheckIn.count({ where: { eventId: event.id } })).toBe(0);
  });

  it("refuses an undo that waited behind a setting change", async () => {
    const event = await createEvent(true);
    const rsvp = await register(event.id);
    expect(await scan(rsvp.id, DAY1, "2035-03-06T10:00:00Z")).toMatchObject({ state: "checked-in" });
    await expect(whileLocked(event.id, () => commitUndoCheckInProjection({ rsvpId: rsvp.id, actorUserId: null, source: "online", day: DAY1 }), async (tx) => {
      await tx.rsvpDayCheckIn.deleteMany({ where: { eventId: event.id } });
      await tx.event.update({ where: { id: event.id }, data: { dailyCheckIn: false } });
    })).rejects.toBeInstanceOf(CheckInSettingsChangedError);
  });

  it("keeps the setting and day rows consistent when scans race the real toggle", async () => {
    for (let round = 0; round < 4; round += 1) {
      const event = await createEvent(true);
      const people = await Promise.all(Array.from({ length: 4 }, () => register(event.id)));
      const [toggle, ...scans] = await Promise.all([
        setDailyCheckInForUser(ownerId, { organisationSlug: `race-${suffix}`, eventId: event.id, enabled: false }),
        ...people.map((person) => scan(person.id, DAY1, "2035-03-06T10:00:00Z")),
      ]);
      const stored = await prisma.event.findUniqueOrThrow({ where: { id: event.id }, select: { dailyCheckIn: true } });
      const dayRows = await prisma.rsvpDayCheckIn.count({ where: { eventId: event.id } });
      const checkedIn = await prisma.rSVP.count({ where: { eventId: event.id, checkedInAt: { not: null } } });
      if (stored.dailyCheckIn) {
        // The toggle lost (or never ran): every admitted scan has its day row.
        expect(dayRows).toBe(checkedIn);
      } else {
        // The toggle won: no day rows remain, and every scan was either
        // admitted before it (and its row removed with the Day 1 rows) or refused.
        expect(toggle.ok).toBe(true);
        expect(dayRows).toBe(0);
      }
      for (const result of scans) expect(["checked-in", "settings-changed"]).toContain(result.state);
    }
  });
});
