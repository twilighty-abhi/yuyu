import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { loadEventComparison } from "@/lib/eventDashboard/benchmarks";

/*
 * "Compared with your other events" (lib/eventDashboard/benchmarks.ts):
 * only the organisation's own finished, counted events that started earlier
 * are compared; crew and walk-ins never count; the usual needs three events;
 * registrations at N days before the start and at the same point as now are
 * counted in the database.
 */

const suffix = randomUUID().replace(/-/g, "");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let orgId: string;
let otherOrgId: string;
let counter = 0;
const now = new Date("2027-02-01T12:00:00Z");

async function makeEvent(start: Date, overrides: { organisationId?: string; status?: EventStatus; tags?: string[] } = {}) {
  counter += 1;
  return prisma.event.create({
    data: {
      organisationId: overrides.organisationId ?? orgId,
      title: `Compared event ${counter}`,
      slug: `compared-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * HOUR),
      timezone: "UTC",
      status: overrides.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      tags: overrides.tags ?? [],
      page: { create: { isPublished: true } },
    },
  });
}

/** `daysBefore` sign-ups, each a registration that many days before the event's start. */
async function register(event: { id: string; startDateTime: Date }, daysBefore: number[], extra: { status?: RsvpStatus; checkedIn?: boolean; isCrew?: boolean } = {}) {
  for (const days of daysBefore) {
    counter += 1;
    const email = `compared-${counter}-${suffix}@example.test`;
    await prisma.rSVP.create({
      data: {
        eventId: event.id,
        status: extra.status ?? RsvpStatus.CONFIRMED,
        attendeeKey: `guest:${email}`,
        guestEmail: email,
        guestName: `Guest ${counter}`,
        isCrew: extra.isCrew ?? false,
        createdAt: new Date(event.startDateTime.getTime() - days * DAY),
        checkedInAt: extra.checkedIn ? event.startDateTime : null,
      },
    });
  }
}

async function feedback(eventId: string, responses: number) {
  const form = await prisma.eventFeedbackForm.create({ data: { eventId } });
  for (let index = 0; index < responses; index += 1) await prisma.eventFeedbackResponse.create({ data: { formId: form.id } });
}

beforeAll(async () => {
  orgId = (await prisma.organisation.create({ data: { name: "Compared org", slug: `compared-${suffix}` } })).id;
  otherOrgId = (await prisma.organisation.create({ data: { name: "Other org", slug: `compared-other-${suffix}` } })).id;
});

afterAll(async () => {
  await prisma.event.deleteMany({ where: { organisationId: { in: [orgId, otherOrgId] } } });
  await prisma.organisation.deleteMany({ where: { id: { in: [orgId, otherOrgId] } } });
  await prisma.$disconnect();
});

describe("loadEventComparison", () => {
  it("compares with the organisation's own finished events only, and needs three for the usual", async () => {
    const current = await makeEvent(new Date(now.getTime() + 10 * DAY));
    expect(await loadEventComparison(orgId, current, now)).toBeNull();

    const first = await makeEvent(new Date(now.getTime() - 60 * DAY));
    await register(first, [40, 20, 10, 3], { checkedIn: true });
    await register(first, [2], { status: RsvpStatus.WAITLISTED });
    // Crew never count.
    await register(first, [50], { isCrew: true, checkedIn: true });
    await feedback(first.id, 2);

    // Not comparable: another organisation, a draft, a cancelled event, an unfinished one, one with no registrations.
    const foreign = await makeEvent(new Date(now.getTime() - 20 * DAY), { organisationId: otherOrgId });
    await register(foreign, [1, 1, 1]);
    const draft = await makeEvent(new Date(now.getTime() - 15 * DAY), { status: EventStatus.DRAFT });
    await register(draft, [1]);
    const cancelled = await makeEvent(new Date(now.getTime() - 14 * DAY), { status: EventStatus.CANCELLED });
    await register(cancelled, [1]);
    const running = await makeEvent(new Date(now.getTime() - HOUR));
    await register(running, [1]);
    await makeEvent(new Date(now.getTime() - 13 * DAY));

    const second = await makeEvent(new Date(now.getTime() - 30 * DAY), { status: EventStatus.HIDDEN });
    await register(second, [15, 12, 5, 0.5], { checkedIn: false });

    await register(current, [20, 12, 11]);
    await register(current, [9], { isCrew: true });

    const comparison = (await loadEventComparison(orgId, current, now))!;
    expect(comparison.pool).toEqual({ kind: "all" });
    expect(comparison.previous?.id).toBe(second.id);
    expect(comparison.usual).toBeNull();
    expect(comparison.daysOut).toBe(10);
    // The current event: 3 registrations, its 7-day and later points still ahead.
    expect(comparison.current).toMatchObject({ registrations: 3, going: 3, atSamePoint: 3 });
    expect(comparison.current.atDays).toEqual({ 30: 0, 14: 1, 7: null, 1: null, 0: null });
    // The previous event at the same point (10 days before its start): 2 of its 4.
    expect(comparison.previous).toMatchObject({ registrations: 4, going: 4, checkedIn: 0, atSamePoint: 2 });
    expect(comparison.previous!.atDays).toEqual({ 30: 0, 14: 1, 7: 2, 1: 3, 0: 4 });
  });

  it("takes the median of up to ten recent events, preferring a shared tag", async () => {
    const tagged = async (daysAgo: number, signups: number[], checked: number) => {
      const event = await makeEvent(new Date(now.getTime() - daysAgo * DAY), { tags: ["meetup"] });
      await register(event, signups.slice(0, checked), { checkedIn: true });
      await register(event, signups.slice(checked));
      return event;
    };
    const a = await tagged(100, [30, 10, 5, 1], 2);
    const b = await tagged(90, [20, 8, 6, 2, 1, 0.2], 3);
    const c = await tagged(80, [9, 3], 2);
    await feedback(c.id, 1);
    void a;
    void b;
    const current = await makeEvent(new Date(now.getTime() - 2 * DAY), { tags: ["meetup", "evening"] });
    await register(current, [7, 3, 1], { checkedIn: true });

    const comparison = (await loadEventComparison(orgId, current, now))!;
    expect(comparison.pool).toEqual({ kind: "tag", tag: "meetup" });
    expect(comparison.previous?.id).toBe(c.id);
    expect(comparison.daysOut).toBeNull();
    expect(comparison.current.atSamePoint).toBeNull();
    expect(comparison.current.atDays).toEqual({ 30: 0, 14: 0, 7: 1, 1: 3, 0: 3 });
    // Registrations 4, 6, 2 → 4; going the same; turnouts 50, 50, 100 → 50.
    expect(comparison.usual).toMatchObject({ events: 3, registrations: 4, going: 4, turnout: 50 });
    expect(comparison.usual!.atDays).toEqual({ 30: 0, 14: 1, 7: 2, 1: 4, 0: 4 });
    expect(comparison.previous).toMatchObject({ feedback: 1, checkedIn: 2 });
  });
});
