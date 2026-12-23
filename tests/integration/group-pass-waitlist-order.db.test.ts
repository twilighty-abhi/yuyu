import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus, type Event, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * Event-group bookings honour the waitlist (December 2026 audit, Y-26, D5
 * option A): when a place frees without automatic promotion (an organiser
 * removes a guest or raises the limit), a new booking queues behind the people
 * already waiting instead of taking the place. Events without a limit are
 * unaffected.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { bookGroupPasses } from "@/lib/core/groupPasses";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `pass-waitlist-${suffix}`;
const startedAt = new Date();
let organisationId = "";
let sequence = 0;

async function makeGroup(): Promise<EventGroup> {
  sequence += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId,
      title: `Open day ${sequence}`,
      slug: `open-day-${sequence}`,
      startDateTime: new Date("2035-04-01T00:00:00.000Z"),
      endDateTime: new Date("2035-04-05T00:00:00.000Z"),
      timezone: "UTC",
      isPublished: true,
      allowChildren: true,
      maxChildrenPerRegistration: 2,
    },
  });
}

async function makeEvent(group: EventGroup, capacity: number | null): Promise<Event> {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId,
      title: `Workshop ${sequence}`,
      slug: `workshop-${suffix}-${sequence}`,
      startDateTime: new Date("2035-04-02T10:00:00.000Z"),
      endDateTime: new Date("2035-04-02T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity,
      eventGroupId: group.id,
      groupRole: EventGroupRole.ACTIVITY,
      page: { create: { isPublished: true } },
    },
  });
}

async function book(group: EventGroup, event: Event, label: string, people = 1) {
  sequence += 1;
  const result = await bookGroupPasses({
    orgSlug,
    groupSlug: group.slug,
    contactName: `${label} Contact`,
    contactEmail: `${label}-${sequence}-${suffix}@example.test`,
    bookingAnswers: {},
    guardianConsent: people > 1,
    people: Array.from({ length: people }, (_, i) => ({ name: `${label} Person ${i + 1}`, eventIds: [event.id], answers: {} })),
  }, { userId: null });
  if (!result.ok) throw new Error(result.error);
  return prisma.rSVP.findMany({ where: { eventId: event.id, guestName: { startsWith: `${label} Person` } }, select: { status: true } });
}

describe.sequential("event-group bookings and the waitlist", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: `Pass waitlist ${suffix}`, slug: orgSlug } })).id;
  });

  afterAll(async () => {
    await flushWebhookEmits();
    await prisma.event.updateMany({ where: { organisationId }, data: { eventGroupId: null, groupRole: null } }).catch(() => undefined);
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("a new booking queues behind people already waiting after the limit is raised", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, 1);
    expect(await book(group, event, "first")).toEqual([{ status: RsvpStatus.CONFIRMED }]);
    expect(await book(group, event, "waiter")).toEqual([{ status: RsvpStatus.WAITLISTED }]);
    await prisma.event.update({ where: { id: event.id }, data: { capacity: 3 } });
    // Two places are free, but someone is waiting: the whole booking waits too (not refused as "short of places").
    expect(await book(group, event, "late", 2)).toEqual([{ status: RsvpStatus.WAITLISTED }, { status: RsvpStatus.WAITLISTED }]);
    expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).toBe(1);
  });

  it("an event without a limit confirms new bookings even while old waitlisted rows remain", async () => {
    const group = await makeGroup();
    const event = await makeEvent(group, 1);
    await book(group, event, "first");
    expect(await book(group, event, "waiter")).toEqual([{ status: RsvpStatus.WAITLISTED }]);
    await prisma.event.update({ where: { id: event.id }, data: { capacity: null } });
    expect(await book(group, event, "unlimited")).toEqual([{ status: RsvpStatus.CONFIRMED }]);
  });
});
