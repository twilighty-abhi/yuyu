import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isUserRateLimited: async () => false }));

import { prisma } from "@/lib/db";
import { loadDoorOps, loadLiveDoor } from "@/lib/eventDashboard/doorOps";
import { eventCapabilities } from "@/lib/eventDashboard/capabilities";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { DoorOpsSection } from "@/components/event-dashboard/analytics/DoorOpsSection";
import { GET } from "@/app/api/events/[eventId]/analytics/live/route";

/*
 * Door operations and "Live now" (lib/eventDashboard/doorOps.ts and
 * GET /api/events/:eventId/analytics/live) against real rows: counts stay
 * inside their own event, undos and station check-ins are counted, operator
 * names reach owners and admins only, and the live route answers exactly the
 * Analytics tab's audience with everyone else getting the same empty 404.
 */

const suffix = randomUUID().replace(/-/g, "");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
let orgId = "";
let otherOrgId = "";
let counter = 0;
const users: Record<"owner" | "admin" | "member" | "checkIn" | "registrations" | "outsider" | "nameless", string> = {
  owner: "",
  admin: "",
  member: "",
  checkIn: "",
  registrations: "",
  outsider: "",
  nameless: "",
};

async function makeEvent(organisationId: string, overrides: { start?: Date; end?: Date; dailyCheckIn?: boolean } = {}) {
  counter += 1;
  const start = overrides.start ?? new Date(Date.now() - HOUR);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Door event ${counter}`,
      slug: `door-event-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: overrides.end ?? new Date(start.getTime() + 6 * HOUR),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      dailyCheckIn: overrides.dailyCheckIn ?? false,
      page: { create: { isPublished: true } },
    },
  });
}

async function addGuest(eventId: string, status: RsvpStatus = RsvpStatus.CONFIRMED, checkedInAt: Date | null = null) {
  counter += 1;
  const email = `door-guest-${counter}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId, status, attendeeKey: `guest:${email}`, guestName: `Door guest ${counter}`, guestEmail: email, checkedInAt } });
}

beforeAll(async () => {
  const [org, otherOrg] = await Promise.all([
    prisma.organisation.create({ data: { name: "Door org", slug: `door-${suffix}` } }),
    prisma.organisation.create({ data: { name: "Other door org", slug: `door-other-${suffix}` } }),
  ]);
  orgId = org.id;
  otherOrgId = otherOrg.id;
  for (const key of Object.keys(users) as Array<keyof typeof users>) {
    const user = await prisma.user.create({ data: { name: key === "nameless" ? null : `Door ${key}`, email: `door-${key}-${suffix}@example.test`, emailVerified: new Date() } });
    users[key] = user.id;
  }
  await prisma.membership.createMany({
    data: [
      { userId: users.owner, organisationId: orgId, role: "OWNER" },
      { userId: users.admin, organisationId: orgId, role: "ADMIN" },
      { userId: users.member, organisationId: orgId, role: "MEMBER" },
      { userId: users.outsider, organisationId: otherOrgId, role: "OWNER" },
    ],
  });
});

afterAll(async () => {
  await prisma.event.deleteMany({ where: { organisationId: { in: [orgId, otherOrgId] } } });
  await prisma.organisation.deleteMany({ where: { id: { in: [orgId, otherOrgId] } } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
  await prisma.$disconnect();
});

describe("loadDoorOps", () => {
  it("counts every check-in and undo of the event by minute, source and operator", async () => {
    const event = await makeEvent(orgId, { start: new Date(Date.UTC(2026, 5, 1, 17, 0)) });
    const other = await makeEvent(orgId, { start: event.startDateTime });
    const at = (minute: number, seconds = 0) => new Date(event.startDateTime.getTime() + minute * MINUTE + seconds * 1000);
    const guests = await Promise.all(Array.from({ length: 8 }, (_, index) => addGuest(event.id, RsvpStatus.CONFIRMED, index < 7 ? at(10) : null)));
    const elsewhere = await addGuest(other.id);

    await prisma.checkInEvent.createMany({
      data: [
        // 3 in minute 10, 2 in minute 11, then a quiet gap and one more.
        { rsvpId: guests[0]!.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: at(10, 5) },
        { rsvpId: guests[1]!.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: at(10, 20) },
        { rsvpId: guests[2]!.id, actorUserId: users.nameless, action: "CHECKED_IN", source: "mobile-scan", occurredAt: at(10, 50) },
        { rsvpId: guests[3]!.id, actorUserId: null, action: "CHECKED_IN", source: "venue-station", occurredAt: at(11, 1) },
        { rsvpId: guests[4]!.id, actorUserId: null, action: "CHECKED_IN", source: "venue-station", occurredAt: at(11, 30) },
        { rsvpId: guests[5]!.id, actorUserId: users.registrations, action: "CHECKED_IN", source: "offline-sync", occurredAt: at(40) },
        // Checked in, undone, checked in again from the app.
        { rsvpId: guests[6]!.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: at(12) },
        { rsvpId: guests[6]!.id, actorUserId: users.admin, action: "CHECK_IN_UNDONE", source: "online", occurredAt: at(13) },
        { rsvpId: guests[6]!.id, actorUserId: users.nameless, action: "CHECKED_IN", source: "mobile-manual", occurredAt: at(14) },
        // Another event's busy minute never counts here.
        { rsvpId: elsewhere.id, actorUserId: users.outsider, action: "CHECKED_IN", source: "online", occurredAt: at(10, 30) },
        { rsvpId: elsewhere.id, actorUserId: users.outsider, action: "CHECKED_IN", source: "online", occurredAt: at(10, 31) },
      ],
    });

    const forAdmin = await loadDoorOps(event, true);
    expect(forAdmin).not.toBeNull();
    expect(forAdmin!.checkIns).toBe(8);
    expect(forAdmin!.undos).toBe(1);
    expect(forAdmin!.peak).toEqual({ minute: at(10), count: 3 });
    // Minutes 10..14: 3 + 2 + 1 + 0 + 1.
    expect(forAdmin!.sustained).toEqual({ start: at(10), count: 7, perMinute: 1.4 });
    expect(forAdmin!.sources).toEqual({ desk: 3, mobile: 2, station: 2, offline: 1, api: 0 });
    expect(forAdmin!.staff).toBe(3);
    expect(forAdmin!.station).toBe(true);
    expect(forAdmin!.days).toBeNull();
    expect(forAdmin!.operators!.rows).toEqual([
      { kind: "person", label: "Door admin", checkIns: 3, undos: 1 },
      { kind: "person", label: "Unnamed account", checkIns: 2, undos: 0 },
      { kind: "person", label: "Door registrations", checkIns: 1, undos: 0 },
      { kind: "station", label: "Door station", checkIns: 2, undos: 0 },
    ]);
    expect(JSON.stringify(forAdmin)).not.toContain("@example.test");

    // Everyone else with the Analytics tab gets the count, never the names.
    const forCollaborator = await loadDoorOps(event, false);
    expect(forCollaborator!.operators).toBeNull();
    expect(forCollaborator!.staff).toBe(3);
    expect(JSON.stringify(forCollaborator)).not.toContain("Door admin");
  });

  it("is empty for an event nobody has been checked into, without reading history", async () => {
    const event = await makeEvent(orgId);
    const guest = await addGuest(event.id);
    expect(await loadDoorOps(event, true)).toBeNull();
    // Undo-only history (everyone checked in was undone) is not worth a card either.
    await prisma.checkInEvent.create({ data: { rsvpId: guest.id, actorUserId: users.admin, action: "CHECK_IN_UNDONE", source: "online" } });
    expect(await loadDoorOps(event, true)).toBeNull();
  });

  it("breaks a per-day event down by day and counts check-in list activity", async () => {
    const start = new Date(Date.UTC(2026, 5, 10, 9, 0));
    const event = await makeEvent(orgId, { start, end: new Date(Date.UTC(2026, 5, 11, 18, 0)), dailyCheckIn: true });
    const [a, b] = await Promise.all([addGuest(event.id), addGuest(event.id)]);
    const day1 = new Date(Date.UTC(2026, 5, 10));
    const day2 = new Date(Date.UTC(2026, 5, 11));
    await prisma.checkInEvent.createMany({
      data: [
        { rsvpId: a.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: new Date(Date.UTC(2026, 5, 10, 9, 5)), day: day1 },
        { rsvpId: b.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: new Date(Date.UTC(2026, 5, 10, 9, 5, 30)), day: day1 },
        { rsvpId: a.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: new Date(Date.UTC(2026, 5, 11, 10, 0)), day: day2 },
        { rsvpId: a.id, actorUserId: users.admin, action: "CHECK_IN_UNDONE", source: "online", occurredAt: new Date(Date.UTC(2026, 5, 11, 10, 1)), day: day2 },
      ],
    });
    const list = await prisma.checkInList.create({ data: { eventId: event.id, name: "Lunch" } });
    await prisma.checkInListEvent.createMany({
      data: [
        { listId: list.id, rsvpId: a.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: new Date(Date.UTC(2026, 5, 10, 12, 0, 10)) },
        { listId: list.id, rsvpId: b.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: new Date(Date.UTC(2026, 5, 10, 12, 0, 40)) },
        { listId: list.id, rsvpId: b.id, actorUserId: users.admin, action: "CHECK_IN_UNDONE", source: "online", occurredAt: new Date(Date.UTC(2026, 5, 10, 12, 2)) },
      ],
    });

    const ops = (await loadDoorOps(event, false))!;
    expect(ops.days!.map((day) => [day.number, day.checkIns, day.undos, day.peak?.count ?? null])).toEqual([
      [1, 2, 0, 2],
      [2, 1, 1, 1],
    ]);
    expect(ops.lists).toHaveLength(1);
    expect(ops.lists[0]).toMatchObject({ id: list.id, name: "Lunch", archived: false, checkIns: 2, undos: 1, peak: { count: 2 } });
  });
});

describe("loadLiveDoor", () => {
  it("counts arrivals in the last 15 and 60 minutes inside the event only", async () => {
    const now = new Date();
    const event = await makeEvent(orgId, { start: new Date(now.getTime() - HOUR) });
    const other = await makeEvent(orgId, { start: event.startDateTime });
    await addGuest(event.id, RsvpStatus.CONFIRMED, new Date(now.getTime() - 5 * MINUTE));
    await addGuest(event.id, RsvpStatus.CONFIRMED, new Date(now.getTime() - 30 * MINUTE));
    await addGuest(event.id, RsvpStatus.CONFIRMED, new Date(now.getTime() - 3 * HOUR));
    await addGuest(event.id);
    await addGuest(event.id, RsvpStatus.WAITLISTED);
    await addGuest(other.id, RsvpStatus.CONFIRMED, new Date(now.getTime() - MINUTE));
    const list = await prisma.checkInList.create({ data: { eventId: event.id, name: "Swag" } });
    await prisma.checkInList.create({ data: { eventId: event.id, name: "Old", archived: true } });

    const live = await loadLiveDoor(event, now);
    expect(live).toEqual({ asOf: now.toISOString(), going: 4, checkedIn: 3, day: null, arrivalsLast15Minutes: 1, arrivalsLastHour: 2, lists: [{ id: list.id, collected: 0, eligible: 4 }] });
  });

  it("counts today's day on a per-day event", async () => {
    const now = new Date();
    const event = await makeEvent(orgId, { start: new Date(now.getTime() - 30 * HOUR), end: new Date(now.getTime() + 30 * HOUR), dailyCheckIn: true });
    const guest = await addGuest(event.id, RsvpStatus.CONFIRMED, new Date(now.getTime() - 26 * HOUR));
    const { currentCheckInDay, checkInDayToDbDate } = await import("@/lib/checkInDays");
    const today = currentCheckInDay(event, now);
    await prisma.rsvpDayCheckIn.create({ data: { eventId: event.id, rsvpId: guest.id, day: checkInDayToDbDate(today.date), checkedInAt: new Date(now.getTime() - 2 * MINUTE), source: "online" } });
    const live = await loadLiveDoor(event, now);
    expect(live.day).toBe(today.number);
    expect(live.checkedIn).toBe(1);
    expect(live.arrivalsLast15Minutes).toBe(1);
  });
});

describe("GET /api/events/:eventId/analytics/live", () => {
  let eventId = "";
  let otherEventId = "";

  beforeAll(async () => {
    const event = await makeEvent(orgId);
    eventId = event.id;
    otherEventId = (await makeEvent(otherOrgId)).id;
    await addGuest(eventId, RsvpStatus.CONFIRMED, new Date(Date.now() - MINUTE));
    await prisma.eventCollaborator.createMany({
      data: [
        { eventId, userId: users.checkIn, permissions: [EventPermission.CHECK_IN] },
        { eventId, userId: users.registrations, permissions: [EventPermission.MANAGE_REGISTRATIONS] },
        // A grant is per event: MANAGE_REGISTRATIONS on another organisation's event gives nothing here.
        { eventId: otherEventId, userId: users.checkIn, permissions: [EventPermission.MANAGE_REGISTRATIONS] },
      ],
    });
  });

  const call = async (userId: string, id = eventId) => {
    identity.id = userId;
    return GET(new Request(`https://events.example.test/api/events/${id}/analytics/live`), { params: Promise.resolve({ eventId: id }) });
  };

  it("answers owners, admins and MANAGE_REGISTRATIONS collaborators with counts", async () => {
    for (const userId of [users.owner, users.admin, users.registrations]) {
      const response = await call(userId);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const body = await response.json();
      expect(body).toMatchObject({ going: 1, checkedIn: 1, arrivalsLast15Minutes: 1, day: null, lists: [] });
    }
  });

  it("gives everyone else, unknown events and other organisations' events the same empty 404", async () => {
    const refusals = [
      await call(""),
      await call(users.member),
      await call(users.checkIn),
      await call(users.outsider),
      await call(users.owner, otherEventId),
      await call(users.member, otherEventId),
      await call(users.registrations, otherEventId),
      await call(users.owner, `missing${suffix}`),
    ];
    for (const response of refusals) {
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).toBe("");
    }
    // The other organisation's owner, and that event's own collaborator, can read it.
    expect((await call(users.outsider, otherEventId)).status).toBe(200);
    expect((await call(users.checkIn, otherEventId)).status).toBe(200);
  });
});

describe("DoorOpsSection", () => {
  async function render(role: "ADMIN" | "MEMBER" | null, grant: EventPermission[], event: Awaited<ReturnType<typeof makeEvent>>) {
    const full = await prisma.event.findUniqueOrThrow({ where: { id: event.id }, include: { page: { include: { sections: true } }, highlights: true, speakers: true, sponsors: true, resources: true, faqs: true, sessions: { include: { speakers: true } } } });
    const ctx = {
      organisation: { id: orgId, slug: `door-${suffix}`, name: "Door org" },
      event: full,
      userId: users.admin,
      origin: "https://events.example.test",
      now: new Date(),
      permissions: eventCapabilities(role, grant),
    } as unknown as EventDashboardContext;
    const element = await DoorOpsSection({ ctx });
    return element ? renderToStaticMarkup(element) : "";
  }

  it("shows operator names to admins only and the live card while the event is on", async () => {
    const event = await makeEvent(orgId);
    const guest = await addGuest(event.id, RsvpStatus.CONFIRMED, new Date(Date.now() - MINUTE));
    await prisma.checkInEvent.create({ data: { rsvpId: guest.id, actorUserId: users.admin, action: "CHECKED_IN", source: "online", occurredAt: new Date(Date.now() - MINUTE) } });

    const admin = await render("ADMIN", [], event);
    expect(admin).toContain("Live now");
    expect(admin).toContain("How the door ran");
    expect(admin).toContain("Who checked people in");
    expect(admin).toContain("Door admin");

    const collaborator = await render(null, [EventPermission.MANAGE_REGISTRATIONS], event);
    expect(collaborator).toContain("How the door ran");
    expect(collaborator).toContain("1 person checked guests in");
    expect(collaborator).not.toContain("Who checked people in");
    expect(collaborator).not.toContain("Door admin");

    // Without the Analytics capability nothing renders at all.
    expect(await render(null, [EventPermission.CHECK_IN], event)).toBe("");
  });
});
