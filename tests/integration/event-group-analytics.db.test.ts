import { randomBytes, randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus, type EventGroup } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { loadGroupAnalytics } from "@/lib/eventGroupAnalytics";
import { bookingSizes, peopleMix } from "@/lib/eventGroupAnalyticsMetrics";

/*
 * Event-group analytics (lib/eventGroupAnalytics.ts, docs/EVENT_GROUPS.md
 * "Group analytics"): the group is found only inside its organisation, crew
 * and cancelled events stay out of the totals, walk-ins are told apart from
 * pre-booked places, children and ages are bucketed with small groups
 * suppressed, days follow the group's timezone, and nothing but counts leaves
 * the loader.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
let organisationId = "";
let otherOrganisationId = "";
let sequence = 0;
const token = () => randomBytes(24).toString("base64url");
const secrets: string[] = [];

async function makeGroup(orgId: string, timezone = "Asia/Kolkata") {
  sequence += 1;
  return prisma.eventGroup.create({
    data: {
      organisationId: orgId,
      title: `Science fair ${sequence}`,
      slug: `science-fair-${suffix}-${sequence}`,
      startDateTime: new Date("2026-03-10T03:00:00.000Z"),
      endDateTime: new Date("2026-03-12T12:00:00.000Z"),
      timezone,
      isPublished: true,
      allowChildren: true,
      collectMinorDetails: true,
    },
  });
}

async function makeEvent(group: EventGroup, role: EventGroupRole, options: { status?: EventStatus; capacity?: number } = {}) {
  sequence += 1;
  return prisma.event.create({
    data: {
      organisationId: group.organisationId,
      title: `Session ${sequence}`,
      slug: `group-analytics-${suffix}-${sequence}`,
      startDateTime: new Date("2026-03-10T04:00:00.000Z"),
      endDateTime: new Date("2026-03-11T12:00:00.000Z"),
      timezone: "Asia/Kolkata",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity ?? null,
      eventGroupId: group.id,
      groupRole: role,
      page: { create: { isPublished: (options.status ?? EventStatus.PUBLISHED) === EventStatus.PUBLISHED } },
    },
  });
}

/** One booking: a contact and children with the given ages (null: age not asked). */
async function makeBooking(group: EventGroup, childAges: Array<number | null>, createdAt: Date) {
  sequence += 1;
  const contactEmail = `contact-${sequence}-${suffix}@example.test`;
  secrets.push(contactEmail);
  const booking = await prisma.passBooking.create({
    data: { eventGroupId: group.id, contactName: `Contact ${sequence}`, contactEmail, manageTokenHash: randomBytes(32).toString("hex"), createdAt },
  });
  const passes = [];
  for (const [index, age] of [undefined, ...childAges].entries()) {
    const isChild = age !== undefined;
    const scanCode = `yyp_${token()}`;
    const viewToken = token();
    const name = `${isChild ? "Child" : "Parent"} ${sequence}-${index} ${suffix}`;
    secrets.push(scanCode, viewToken, name);
    passes.push(
      await prisma.pass.create({
        data: { bookingId: booking.id, eventGroupId: group.id, name, isChild, isMinor: isChild, guardianName: isChild ? `Contact ${sequence}` : null, age: isChild ? age : null, scanCode, viewToken, sortOrder: index, createdAt },
      }),
    );
  }
  return passes;
}

async function register(eventId: string, pass: { id: string; name: string }, options: { status?: RsvpStatus; checkedInAt?: Date; isWalkIn?: boolean } = {}) {
  return prisma.rSVP.create({
    data: {
      eventId,
      passId: pass.id,
      attendeeKey: `pass:${pass.id}`,
      guestEmail: `contact-${suffix}@example.test`,
      guestName: pass.name,
      status: options.status ?? RsvpStatus.CONFIRMED,
      checkedInAt: options.checkedInAt ?? null,
      isWalkIn: options.isWalkIn ?? false,
    },
  });
}

beforeAll(async () => {
  const [org, otherOrg] = await Promise.all([
    prisma.organisation.create({ data: { name: `Group analytics ${suffix}`, slug: `group-analytics-${suffix}` } }),
    prisma.organisation.create({ data: { name: `Group analytics other ${suffix}`, slug: `group-analytics-other-${suffix}` } }),
  ]);
  organisationId = org.id;
  otherOrganisationId = otherOrg.id;
});

afterAll(async () => {
  const ids = [organisationId, otherOrganisationId].filter(Boolean);
  await prisma.rSVP.deleteMany({ where: { event: { organisationId: { in: ids } } } });
  await prisma.event.updateMany({ where: { organisationId: { in: ids } }, data: { eventGroupId: null, groupRole: null } });
  await prisma.organisation.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("loadGroupAnalytics", () => {
  it("returns null for a group of another organisation and for an unknown id", async () => {
    const otherGroup = await makeGroup(otherOrganisationId);
    await makeEvent(otherGroup, EventGroupRole.MAIN_ENTRY);
    expect(await loadGroupAnalytics(organisationId, otherGroup.id)).toBeNull();
    expect(await loadGroupAnalytics(organisationId, `missing-${suffix}`)).toBeNull();
    expect(await loadGroupAnalytics(otherOrganisationId, otherGroup.id)).not.toBeNull();
  });

  it("gives zeros for a group nobody has booked yet", async () => {
    const group = await makeGroup(organisationId);
    await makeEvent(group, EventGroupRole.MAIN_ENTRY, { capacity: 20 });
    const data = (await loadGroupAnalytics(organisationId, group.id))!;
    expect(data.events).toHaveLength(1);
    expect(data.events[0]).toMatchObject({ confirmed: 0, checkedIn: 0, walkIns: 0, capacity: 20 });
    expect(data.funnel.passes).toBe(0);
    expect(data.bookingSizes).toEqual([]);
    expect(data.bookingDays).toEqual([]);
    expect(data.checkInDays).toEqual([]);
  });

  it("counts places, walk-ins, children and check-ins, leaving out crew and cancelled events", async () => {
    const group = await makeGroup(organisationId);
    const main = await makeEvent(group, EventGroupRole.MAIN_ENTRY, { capacity: 100 });
    const activity = await makeEvent(group, EventGroupRole.ACTIVITY, { capacity: 10 });
    const cancelled = await makeEvent(group, EventGroupRole.ACTIVITY, { status: EventStatus.CANCELLED });

    // 20:00 UTC on 1 March is 01:30 on 2 March in Kolkata.
    const early = new Date("2026-03-01T20:00:00.000Z");
    const later = new Date("2026-03-05T10:00:00.000Z");
    const passes = [
      ...(await makeBooking(group, [3, 7], early)),
      ...(await makeBooking(group, [5, 6, 8, 9], early)),
      ...(await makeBooking(group, [], early)),
      ...(await makeBooking(group, [], early)),
      ...(await makeBooking(group, [], later)),
      ...(await makeBooking(group, [], later)),
      ...(await makeBooking(group, [], later)),
    ];
    // A booking whose only place was cancelled: its pass holds no place.
    const [placeless] = await makeBooking(group, [], later);
    expect(passes).toHaveLength(13);

    // Main entry: all 13 confirmed, the first 10 checked in at 20:00 UTC on 10 March (11 March in Kolkata).
    const mainIn = new Date("2026-03-10T20:00:00.000Z");
    for (const [index, pass] of passes.entries()) await register(main.id, pass, index < 10 ? { checkedInAt: mainIn } : {});
    // Activity: 6 pre-booked (4 checked in), 1 walk-in, 2 waitlisted.
    const activityIn = new Date("2026-03-11T05:00:00.000Z");
    for (const [index, pass] of passes.slice(0, 6).entries()) await register(activity.id, pass, index < 4 ? { checkedInAt: activityIn } : {});
    await register(activity.id, passes[6]!, { checkedInAt: activityIn, isWalkIn: true });
    for (const pass of passes.slice(10, 12)) await register(activity.id, pass, { status: RsvpStatus.WAITLISTED });
    // A cancelled event's places and check-ins stay out of every total.
    for (const pass of passes.slice(0, 5)) await register(cancelled.id, pass, { checkedInAt: activityIn });
    // Crew never count.
    await prisma.rSVP.create({ data: { eventId: main.id, attendeeKey: `guest:crew-${suffix}@example.test`, guestEmail: `crew-${suffix}@example.test`, guestName: "Crew", isCrew: true, checkedInAt: mainIn } });

    const data = (await loadGroupAnalytics(organisationId, group.id))!;
    expect(data.timeZone).toBe("Asia/Kolkata");

    const byId = new Map(data.events.map((event) => [event.id, event]));
    expect(byId.get(main.id)).toMatchObject({ role: "MAIN_ENTRY", confirmed: 13, waitlisted: 0, checkedIn: 10, walkIns: 0, preBookedCheckedIn: 10, capacity: 100 });
    expect(byId.get(activity.id)).toMatchObject({ role: "ACTIVITY", confirmed: 7, waitlisted: 2, checkedIn: 5, walkIns: 1, preBookedCheckedIn: 4, mainEntryHolders: 7 });
    expect(byId.get(cancelled.id)).toMatchObject({ status: "CANCELLED", confirmed: 5 });

    expect(data.funnel).toEqual({ passes: 14, withoutPlaces: 1, places: 20, mainEntryPlace: 13, mainEntryIn: 10, activityPlace: 7, activityIn: 5, mainEntryAndActivityIn: 5 });
    expect(placeless).toBeDefined();

    expect(data.passes).toMatchObject({ passes: 14, children: 6, minors: 6, age0to4: 1, age5to9: 5, age10to14: 0, childAgeUnknown: 0 });
    const mix = peopleMix(data.passes);
    expect(mix.children).toBe(6);
    expect(mix.ageBuckets.find((bucket) => bucket.label === "0–4")!.count).toBeNull();
    expect(mix.ageBuckets.find((bucket) => bucket.label === "5–9")!.count).toBe(5);

    expect(data.bookingSizes).toEqual([
      { people: 1, bookings: 6 },
      { people: 3, bookings: 1 },
      { people: 5, bookings: 1 },
    ]);
    expect(bookingSizes(data.bookingSizes).buckets.map((bucket) => bucket.count)).toEqual([6, 0, null, 0, null]);

    expect(data.bookingDays).toEqual([
      { day: "2026-03-02", bookings: 4, passes: 10 },
      { day: "2026-03-05", bookings: 4, passes: 4 },
    ]);
    expect(data.checkInDays).toEqual([{ day: "2026-03-11", mainEntry: 10, activities: 5 }]);

    // Counts only: no names, emails, scan codes or pass links.
    const serialised = JSON.stringify(data);
    for (const secret of secrets) expect(serialised).not.toContain(secret);
  });

  it("counts each day of a per-day check-in event", async () => {
    const group = await makeGroup(organisationId, "UTC");
    const main = await makeEvent(group, EventGroupRole.MAIN_ENTRY);
    await prisma.event.update({ where: { id: main.id }, data: { dailyCheckIn: true } });
    const passes = await makeBooking(group, [], new Date("2026-03-01T10:00:00.000Z"));
    const rsvp = await register(main.id, passes[0]!, { checkedInAt: new Date("2026-03-10T09:00:00.000Z") });
    await prisma.rsvpDayCheckIn.createMany({
      data: [
        { eventId: main.id, rsvpId: rsvp.id, day: new Date("2026-03-10T00:00:00.000Z"), checkedInAt: new Date("2026-03-10T09:00:00.000Z"), source: "online" },
        { eventId: main.id, rsvpId: rsvp.id, day: new Date("2026-03-11T00:00:00.000Z"), checkedInAt: new Date("2026-03-11T09:00:00.000Z"), source: "online" },
      ],
    });
    const data = (await loadGroupAnalytics(organisationId, group.id))!;
    expect(data.checkInDays).toEqual([
      { day: "2026-03-10", mainEntry: 1, activities: 0 },
      { day: "2026-03-11", mainEntry: 1, activities: 0 },
    ]);
    expect(data.events[0]).toMatchObject({ confirmed: 1, checkedIn: 1 });
  });
});
