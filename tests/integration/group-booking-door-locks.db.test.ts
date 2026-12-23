import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * Group bookings and the door (docs/EVENT_GROUPS.md): a public booking is
 * bounded (MAX_REGISTRATIONS_PER_BOOKING, MAX_EVENTS_PER_PERSON) and refused
 * cheaply above that, and its Event row locks (FOR NO KEY UPDATE) never make
 * a door check-in (FOR KEY SHARE) wait.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { addEventsWithManageToken, bookGroupPasses, MAX_EVENTS_PER_PERSON, MAX_REGISTRATIONS_PER_BOOKING } from "@/lib/core/groupPasses";
import { commitCheckInProjection } from "@/lib/checkInMutations";
import { generatePassManageToken, generateScanCode, generateViewToken } from "@/lib/passTokens";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `door-locks-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let sequence = 0;

async function makeGroup(maxChildrenPerRegistration = 10): Promise<EventGroup> {
  sequence += 1;
  return prisma.eventGroup.create({
    data: { organisationId, title: `Lock fest ${sequence}`, slug: `lock-fest-${sequence}`, startDateTime: new Date(Date.now() - 3_600_000), endDateTime: new Date(Date.now() + 3 * 86_400_000), timezone: "UTC", isPublished: true, allowChildren: true, maxChildrenPerRegistration },
  });
}

async function makeEvents(group: EventGroup, count: number, capacity: number | null = 5000) {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    sequence += 1;
    const start = new Date(Date.now() + 3_600_000);
    const event = await prisma.event.create({
      data: {
        organisationId,
        title: `Contest ${sequence}`,
        slug: `contest-${suffix}-${sequence}`,
        startDateTime: start,
        endDateTime: new Date(start.getTime() + 8 * 3_600_000),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        capacity,
        eventGroupId: group.id,
        groupRole: index === 0 ? EventGroupRole.MAIN_ENTRY : EventGroupRole.ACTIVITY,
        page: { create: { isPublished: true } },
      },
      select: { id: true },
    });
    ids.push(event.id);
  }
  return ids;
}

/** A confirmed pass registration at `eventId`, waiting at the door. */
async function seedGuest(group: EventGroup, eventId: string) {
  sequence += 1;
  const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: "Door Guest", contactEmail: `door-${sequence}-${suffix}@example.test`, manageTokenHash: `lock-${sequence}-${suffix}` } });
  const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name: "Door Guest", scanCode: generateScanCode(), viewToken: generateViewToken() } });
  return prisma.rSVP.create({ data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: pass.name, guestEmail: booking.contactEmail, status: RsvpStatus.CONFIRMED }, select: { id: true } });
}

function bookingInput(group: EventGroup, people: number, eventIds: string[]) {
  sequence += 1;
  return {
    orgSlug,
    groupSlug: group.slug,
    contactName: "Big Contact",
    contactEmail: `big-${sequence}-${suffix}@example.test`,
    bookingAnswers: {},
    // A parent and their children (docs/EVENT_GROUPS.md, "Registering children").
    guardianConsent: people > 1,
    people: Array.from({ length: people }, (_, index) => ({ name: `Person ${String.fromCharCode(65 + index)}`, eventIds, answers: {} })),
  };
}

function checkIn(rsvpId: string) {
  return commitCheckInProjection({ rsvpId, actorUserId: null, source: "online", checkedInAt: new Date(), force: false, day: null });
}

/** Holds `lock` on the Event row in an open transaction until `release` resolves. */
async function holdEventLock(eventId: string, lock: "FOR NO KEY UPDATE" | "FOR KEY SHARE") {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => { locked = resolve; });
  const done = prisma.$transaction(async (tx) => {
    if (lock === "FOR NO KEY UPDATE") await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR NO KEY UPDATE`;
    else await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR KEY SHARE`;
    locked();
    await released;
  }, { timeout: 20_000 });
  await isLocked;
  return { release: async () => { release(); await done; } };
}

describe.sequential("group bookings and door check-in locks", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: `Door locks ${suffix}`, slug: orgSlug } })).id;
  });

  afterAll(async () => {
    await flushWebhookEmits();
    if (organisationId) {
      await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
      await prisma.organisation.delete({ where: { id: organisationId } });
    }
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("refuses more than 20 events for one person, and more than 40 registrations, before any lock", async () => {
    const group = await makeGroup();
    const eventIds = await makeEvents(group, 25);
    let t0 = Date.now();
    const onePersonAll = await bookGroupPasses(bookingInput(group, 1, eventIds), { userId: null });
    expect(onePersonAll).toMatchObject({ ok: false, error: expect.stringContaining(`at most ${MAX_EVENTS_PER_PERSON} events`) });
    expect(Date.now() - t0).toBeLessThan(1000);
    t0 = Date.now();
    const tooMany = await bookGroupPasses(bookingInput(group, 3, eventIds.slice(0, 14)), { userId: null });
    expect(tooMany).toMatchObject({ ok: false, error: expect.stringContaining(`at most ${MAX_REGISTRATIONS_PER_BOOKING} places across events`) });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(await prisma.rSVP.count({ where: { eventId: { in: eventIds } } })).toBe(0);
  });

  it("books the largest allowed booking (2 people x 20 events) in one go", async () => {
    const group = await makeGroup();
    const eventIds = await makeEvents(group, 20);
    const result = await bookGroupPasses(bookingInput(group, 2, eventIds), { userId: null });
    expect(result).toMatchObject({ ok: true, data: { kind: "created" } });
    expect(await prisma.rSVP.count({ where: { eventId: { in: eventIds }, status: RsvpStatus.CONFIRMED } })).toBe(40);
  });

  it("keeps people in one booking together on the last places, and waitlists a full event", async () => {
    const group = await makeGroup();
    const [open, small] = await makeEvents(group, 2, 3);
    const first = await bookGroupPasses(bookingInput(group, 3, [small!]), { userId: null });
    expect(first.ok).toBe(true);
    const second = await bookGroupPasses(bookingInput(group, 2, [open!, small!]), { userId: null });
    expect(second).toMatchObject({ ok: true, data: { kind: "created" } });
    expect(await prisma.rSVP.groupBy({ by: ["status"], where: { eventId: small! }, _count: { _all: true }, orderBy: { status: "asc" } })).toEqual([
      { status: RsvpStatus.CONFIRMED, _count: { _all: 3 } },
      { status: RsvpStatus.WAITLISTED, _count: { _all: 2 } },
    ]);
    expect(await prisma.rSVP.count({ where: { eventId: open!, status: RsvpStatus.CONFIRMED } })).toBe(2);
    const third = await bookGroupPasses(bookingInput(group, 2, [open!]), { userId: null });
    expect(third).toMatchObject({ ok: false, error: expect.stringContaining("1 place") });
  });

  it("caps events added from the manage link at 20 per request", async () => {
    const group = await makeGroup();
    const eventIds = await makeEvents(group, 21);
    const manage = generatePassManageToken();
    const booking = await prisma.passBooking.create({ data: { eventGroupId: group.id, contactName: "Adder", contactEmail: `adder-${suffix}@example.test`, manageTokenHash: manage.hash } });
    const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: group.id, name: "Adder", scanCode: generateScanCode(), viewToken: generateViewToken() } });
    expect(await addEventsWithManageToken(manage.raw, { passId: pass.id, eventIds })).toMatchObject({ ok: false, error: expect.stringContaining(`at most ${MAX_EVENTS_PER_PERSON} events`) });
    expect(await addEventsWithManageToken(manage.raw, { passId: pass.id, eventIds: eventIds.slice(0, 20) })).toEqual({ ok: true, data: { waitlisted: [] } });
    expect(await prisma.rSVP.count({ where: { passId: pass.id } })).toBe(20);
  });

  it("a door check-in does not wait for a booking's event lock", async () => {
    const group = await makeGroup();
    const [eventId] = await makeEvents(group, 1);
    const guest = await seedGuest(group, eventId!);
    // What lockOpenGroupEvents holds while a booking runs.
    const booking = await holdEventLock(eventId!, "FOR NO KEY UPDATE");
    const t0 = Date.now();
    const pending = checkIn(guest.id);
    const outcome = await Promise.race([pending, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 1500))]);
    await booking.release();
    await pending;
    expect(outcome).toMatchObject({ state: "checked-in" });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("a booking does not wait for a door check-in's event lock, and still counts places", async () => {
    const group = await makeGroup();
    const eventIds = await makeEvents(group, 2);
    // What lockCheckInMode holds while a scan commits.
    const scan = await holdEventLock(eventIds[0]!, "FOR KEY SHARE");
    const pending = bookGroupPasses(bookingInput(group, 2, eventIds), { userId: null });
    const outcome = await Promise.race([pending, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 1500))]);
    await scan.release();
    await pending;
    expect(outcome).toMatchObject({ ok: true, data: { kind: "created" } });
  });

  it("a check-in during the largest allowed booking at the same events is not stalled", async () => {
    const group = await makeGroup();
    const eventIds = await makeEvents(group, 20);
    const guest = await seedGuest(group, eventIds[0]!);
    const booking = bookGroupPasses(bookingInput(group, 2, eventIds), { userId: null });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const t0 = Date.now();
    await checkIn(guest.id);
    const waited = Date.now() - t0;
    expect((await booking).ok).toBe(true);
    expect(waited).toBeLessThan(1000);
  });
});
