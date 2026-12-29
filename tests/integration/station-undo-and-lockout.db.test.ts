import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventEntryMode, EventPermission, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The PIN door station against the real route, limiter and database
 * (docs/SECURITY.md, "Venue check-in stations"):
 * - the station page shows the same PIN form, and nothing about the event,
 *   for every address under an organisation until a valid proof is sent;
 * - strangers sending wrong PINs lock the station for new devices, but not
 *   for a device that unlocked it before (even with an expired proof) or for
 *   signed-in check-in staff;
 * - the station undoes only check-ins it made in the last 10 minutes, and
 *   removes only walk-ins a station added in that time;
 * - an offline check-in older than a later undo stays undone when synced.
 */

process.env.REDIS_URL = "";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";
process.env.AUTH_SECRET ||= "integration-auth-secret-with-at-least-32-characters";

const stationCookie = vi.hoisted(() => ({ value: "" }));
const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }),
  headers: async () => new Headers(),
}));
// The page is rendered as a function; its client components are stand-ins.
vi.mock("@/components/checkin/EventCheckInClient", () => ({ EventCheckInClient: () => "desk" }));
vi.mock("@/components/checkin/CheckInStationUnlock", () => ({ CheckInStationUnlock: function CheckInStationUnlock() { return "unlock"; } }));

import { prisma } from "@/lib/db";
import { POST as stationPost } from "@/app/api/check-in/station/route";
import { POST as stationListsPost } from "@/app/api/check-in/station/lists/route";
import VenueCheckInStationPage from "@/app/[orgSlug]/[eventSlug]/check-in/page";
import { CHECK_IN_STATION_SESSION_MS, createCheckInStationProof, STATION_UNDO_REFUSED } from "@/lib/checkInStation";
import { commitCheckInProjection } from "@/lib/checkInMutations";
import { commitListCheckIn } from "@/lib/checkInListMutations";
import { OFFLINE_CHECK_IN_UNDONE_LATER, syncOfflineCheckInsForUser, undoCheckInForUser } from "@/lib/core/checkin";
import { addStandaloneWalkIn } from "@/lib/core/standaloneWalkIns";
import { eventCheckInDays } from "@/lib/checkInDays";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `station-undo-${suffix}`;
const PIN = "36925814";
let organisationId = "";
let pinHash = "";
const users = { owner: "", checker: "", member: "" };
let sequence = 0;
/** A fresh address block per run, so limiter keys left by an earlier run never matter. */
const net = (Number.parseInt(suffix.slice(0, 4), 16) % 200) + 20;
let hostSeq = 0;
const nextIp = () => `10.${net}.${100 + Math.floor((hostSeq += 1) / 250)}.${hostSeq % 250}`;

async function makeEvent(extra: { privacyType?: EventPrivacyType; pin?: boolean; dailyCheckIn?: boolean; walkIns?: boolean } = {}) {
  sequence += 1;
  const start = new Date(Date.now() - 30 * 60 * 60_000);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Undo station ${sequence} ${suffix}`,
      slug: `undo-station-${sequence}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(Date.now() + 30 * 60 * 60_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: extra.privacyType ?? EventPrivacyType.PUBLIC,
      checkInStationPinHash: extra.pin === false ? null : pinHash,
      dailyCheckIn: extra.dailyCheckIn ?? false,
      checkInDayStartMinute: 0,
      capacity: 20,
      ...(extra.walkIns ? { entryMode: EventEntryMode.WALK_IN, stationCanAdmitWalkIns: true } : {}),
      page: { create: { isPublished: true } },
    },
  });
}

async function guest(eventId: string, name = "Guest") {
  sequence += 1;
  const email = `g${sequence}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${email}`, guestName: name, guestEmail: email, status: RsvpStatus.CONFIRMED } });
}

async function call(event: { slug: string }, body: Record<string, unknown>, ip = nextIp()) {
  const response = await stationPost(new Request("https://lab.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }) }));
  return { status: response.status, body: await response.json() };
}

/** As an unlocked station device of this event. */
async function asStation(event: { id: string; slug: string; checkInStationSecretVersion: number }, body: Record<string, unknown>) {
  stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
  return call(event, body);
}

async function lockByStrangers(event: { slug: string }) {
  // 10 addresses x 5 wrong PINs: the per-address cap, then the event ceiling.
  for (let address = 0; address < 10; address += 1) {
    const ip = nextIp();
    for (let attempt = 0; attempt < 5; attempt += 1) await call(event, { action: "unlock", pin: String(40_000_000 + address * 10 + attempt) }, ip);
  }
}

function renderPage(eventSlug: string) {
  return VenueCheckInStationPage({ params: Promise.resolve({ orgSlug, eventSlug }), searchParams: Promise.resolve({}) });
}

/** The PIN form and its props, or null when the page rendered the station. */
async function unlockForm(eventSlug: string) {
  const page = (await renderPage(eventSlug)) as { props: { children: unknown } };
  const child = page.props.children as { type?: { name?: string }; props?: Record<string, unknown> } | unknown[];
  if (Array.isArray(child) || child.type?.name !== "CheckInStationUnlock") return null;
  return child.props;
}

beforeAll(async () => {
  pinHash = await bcrypt.hash(PIN, 4);
  for (const key of Object.keys(users) as Array<keyof typeof users>) {
    users[key] = (await prisma.user.create({ data: { email: `undo-${key}-${suffix}@example.test`, name: `Undo ${key}`, emailVerified: new Date() } })).id;
  }
  organisationId = (await prisma.organisation.create({
    data: { name: `Station undo ${suffix}`, slug: orgSlug, memberships: { create: [{ userId: users.owner, role: MembershipRole.OWNER }, { userId: users.checker, role: MembershipRole.MEMBER }, { userId: users.member, role: MembershipRole.MEMBER }] } },
  })).id;
});

beforeEach(() => {
  stationCookie.value = "";
  identity.id = "";
});

afterAll(async () => {
  if (organisationId) {
    await prisma.auditEvent.deleteMany({ where: { organisationId } });
    await prisma.organisation.delete({ where: { id: organisationId } });
  }
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
  await prisma.$disconnect();
});

describe("door station page", () => {
  it("shows the same PIN form, and nothing about the event, whether or not the address has a station", async () => {
    const live = await makeEvent();
    const off = await makeEvent({ pin: false });
    const inviteOnly = await makeEvent({ privacyType: EventPrivacyType.INVITE_ONLY, pin: false });
    const draft = await prisma.event.update({ where: { id: (await makeEvent()).id }, data: { status: EventStatus.DRAFT } });
    for (const slug of [live.slug, off.slug, inviteOnly.slug, draft.slug, `missing-${suffix}`]) {
      expect(await unlockForm(slug)).toEqual({ organisationSlug: orgSlug, eventSlug: slug });
    }
    // A proof for another event, or for the old PIN, is no proof at all.
    stationCookie.value = createCheckInStationProof(off.id, off.checkInStationSecretVersion);
    expect(await unlockForm(live.slug)).toEqual({ organisationSlug: orgSlug, eventSlug: live.slug });
    stationCookie.value = createCheckInStationProof(live.id, live.checkInStationSecretVersion + 1);
    expect(await unlockForm(live.slug)).toEqual({ organisationSlug: orgSlug, eventSlug: live.slug });
    // Unlocked: the station itself.
    stationCookie.value = createCheckInStationProof(live.id, live.checkInStationSecretVersion);
    expect(await unlockForm(live.slug)).toBeNull();
  });

  it("never reads the database for a missing, forged or expired proof", async () => {
    const live = await makeEvent();
    const lookup = vi.spyOn(prisma.event, "findFirst");
    try {
      for (const cookie of ["", "garbage", `${createCheckInStationProof(live.id, live.checkInStationSecretVersion)}x`, createCheckInStationProof(live.id, live.checkInStationSecretVersion, Date.now() - CHECK_IN_STATION_SESSION_MS - 1)]) {
        stationCookie.value = cookie;
        expect(await unlockForm(live.slug)).toEqual({ organisationSlug: orgSlug, eventSlug: live.slug });
      }
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });
});

describe("door station wrong-PIN lock", () => {
  it("keeps strangers out once locked, but not a device that unlocked before or signed-in check-in staff", async () => {
    const event = await makeEvent();
    const earlier = createCheckInStationProof(event.id, event.checkInStationSecretVersion, Date.now() - CHECK_IN_STATION_SESSION_MS - 60_000);
    await lockByStrangers(event);
    expect(await prisma.auditEvent.count({ where: { action: "CHECK_IN_STATION_PIN_LOCKED", targetId: event.id } })).toBe(1);
    const stranger = await call(event, { action: "unlock", pin: PIN });
    expect(stranger.status).toBe(429);
    expect(stranger.body.error).toMatch(/locked/);

    // The device's proof expired yesterday: it can't use the station...
    stationCookie.value = earlier;
    expect((await call(event, { action: "bootstrap" })).status).toBe(401);
    // ...but the lock doesn't apply to it.
    expect((await call(event, { action: "unlock", pin: PIN })).status).toBe(200);

    // Check-in staff signed in on the station's browser.
    stationCookie.value = "";
    identity.id = users.checker;
    await prisma.eventCollaborator.create({ data: { userId: users.checker, eventId: event.id, permissions: [EventPermission.CHECK_IN] } });
    expect((await call(event, { action: "unlock", pin: PIN })).status).toBe(200);
    // A member without check-in access is a stranger.
    identity.id = users.member;
    expect((await call(event, { action: "unlock", pin: PIN })).status).toBe(429);
    // An old device of another event, or of the old PIN, is a stranger too.
    identity.id = "";
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion + 1, Date.now() - CHECK_IN_STATION_SESSION_MS - 60_000);
    expect((await call(event, { action: "unlock", pin: PIN })).status).toBe(429);
  });
});

describe("door station undo", () => {
  it("undoes only a check-in the station made in the last 10 minutes", async () => {
    const event = await makeEvent();
    const atDesk = await guest(event.id);
    await commitCheckInProjection({ rsvpId: atDesk.id, actorUserId: users.owner, source: "online", checkedInAt: new Date(), force: false });
    expect(await asStation(event, { action: "undo", rsvpId: atDesk.id })).toEqual({ status: 409, body: { ok: false, error: STATION_UNDO_REFUSED } });
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: atDesk.id } })).checkedInAt).not.toBeNull();

    const own = await guest(event.id);
    expect((await asStation(event, { action: "checkInRsvp", rsvpId: own.id })).status).toBe(200);
    expect(await asStation(event, { action: "undo", rsvpId: own.id })).toEqual({ status: 200, body: { ok: true, data: { walkInRemoved: false } } });
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: own.id } })).checkedInAt).toBeNull();

    const old = await guest(event.id);
    await commitCheckInProjection({ rsvpId: old.id, actorUserId: null, source: "venue-station", checkedInAt: new Date(Date.now() - 11 * 60_000), force: false });
    expect((await asStation(event, { action: "undo", rsvpId: old.id })).status).toBe(409);
    // The desk still undoes anything.
    expect(await undoCheckInForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id, rsvpId: old.id })).toEqual({ ok: true, data: { walkInRemoved: false } });
    // Not checked in: the usual answer.
    expect((await asStation(event, { action: "undo", rsvpId: old.id })).body.error).toBe("This attendee is not currently checked in.");
  });

  it("removes a walk-in's registration only when a station added it in that window", async () => {
    const event = await makeEvent({ walkIns: true });
    const added = await asStation(event, { action: "addWalkIn", person: { name: "Sam Station" } });
    expect(added.status).toBe(200);
    expect(await asStation(event, { action: "undo", rsvpId: added.body.data.rsvpId })).toEqual({ status: 200, body: { ok: true, data: { walkInRemoved: true } } });
    expect(await prisma.rSVP.findUnique({ where: { id: added.body.data.rsvpId } })).toBeNull();

    // Added at the desk, later checked in again at the station: the station's undo keeps it.
    const desk = await addStandaloneWalkIn(event.id, { kind: "desk", userId: users.owner }, { name: "Dee Desk", answers: {} }, { overrideCapacity: false, day: null, source: "online" });
    if (desk.state !== "added") throw new Error(desk.state);
    await prisma.checkInEvent.create({ data: { rsvpId: desk.rsvpId, action: "CHECKED_IN", source: "venue-station" } });
    expect(await asStation(event, { action: "undo", rsvpId: desk.rsvpId })).toEqual({ status: 200, body: { ok: true, data: { walkInRemoved: false } } });
    expect(await prisma.rSVP.findUnique({ where: { id: desk.rsvpId }, select: { status: true, checkedInAt: true } })).toEqual({ status: "CONFIRMED", checkedInAt: null });

    // Added by a station before the window.
    const earlier = await asStation(event, { action: "addWalkIn", person: { name: "Eli Earlier" } });
    await prisma.rSVP.update({ where: { id: earlier.body.data.rsvpId }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    expect(await asStation(event, { action: "undo", rsvpId: earlier.body.data.rsvpId })).toEqual({ status: 200, body: { ok: true, data: { walkInRemoved: false } } });
  });

  it("marks Recent check-ins and search results the station may undo", async () => {
    const event = await makeEvent();
    const own = await guest(event.id, "Own Scan");
    const desk = await guest(event.id, "Desk Scan");
    const old = await guest(event.id, "Old Scan");
    expect((await asStation(event, { action: "checkInRsvp", rsvpId: own.id })).status).toBe(200);
    await commitCheckInProjection({ rsvpId: desk.id, actorUserId: users.owner, source: "online", checkedInAt: new Date(), force: false });
    await commitCheckInProjection({ rsvpId: old.id, actorUserId: null, source: "venue-station", checkedInAt: new Date(Date.now() - 11 * 60_000), force: false });
    const flags = (rows: Array<{ rsvpId: string; stationMayUndo: boolean }>) => Object.fromEntries(rows.map((row) => [row.rsvpId, row.stationMayUndo]));
    const boot = await asStation(event, { action: "bootstrap" });
    expect(flags(boot.body.data.recent)).toEqual({ [own.id]: true, [desk.id]: false, [old.id]: false });
    const page = await asStation(event, { action: "recent" });
    expect(flags(page.body.data.rows)).toEqual({ [own.id]: true, [desk.id]: false, [old.id]: false });
    const found = await asStation(event, { action: "lookup", query: "Scan" });
    expect(flags(found.body.data.rows)).toEqual({ [own.id]: true, [desk.id]: false, [old.id]: false });
  });

  it("undoes list and room check-ins only when a station made them in the last 10 minutes", async () => {
    const event = await makeEvent();
    const list = await prisma.checkInList.create({ data: { eventId: event.id, name: `Swag ${suffix}`, stationEnabled: true } });
    const listCall = async (body: Record<string, unknown>) => {
      stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
      const response = await stationListsPost(new Request("https://lab.example.test/api/check-in/station/lists", { method: "POST", headers: { "content-type": "application/json", "x-real-ip": nextIp() }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }) }));
      return { status: response.status, body: await response.json() };
    };
    const atDesk = await guest(event.id);
    const own = await guest(event.id);
    const old = await guest(event.id);
    await commitListCheckIn({ listId: list.id, rsvpId: atDesk.id, actorUserId: users.owner, source: "online", checkedInAt: new Date(), force: false });
    await commitListCheckIn({ listId: list.id, rsvpId: own.id, actorUserId: null, source: "venue-station", checkedInAt: new Date(), force: false });
    await commitListCheckIn({ listId: list.id, rsvpId: old.id, actorUserId: null, source: "venue-station", checkedInAt: new Date(Date.now() - 11 * 60_000), force: false });
    expect(await listCall({ action: "undo", listId: list.id, rsvpId: atDesk.id })).toEqual({ status: 409, body: { ok: false, error: STATION_UNDO_REFUSED } });
    expect(await listCall({ action: "undo", listId: list.id, rsvpId: old.id })).toEqual({ status: 409, body: { ok: false, error: STATION_UNDO_REFUSED } });
    expect(await prisma.checkInListRecord.count({ where: { listId: list.id } })).toBe(3);
    expect((await listCall({ action: "undo", listId: list.id, rsvpId: own.id })).status).toBe(200);
    expect(await prisma.checkInListRecord.findMany({ where: { listId: list.id }, select: { rsvpId: true } })).toEqual(expect.not.arrayContaining([{ rsvpId: own.id }]));
    expect(await prisma.checkInListEvent.count({ where: { listId: list.id, action: "CHECK_IN_UNDONE", source: "venue-station" } })).toBe(1);
    // Nothing to undo: the usual answer.
    expect((await listCall({ action: "undo", listId: list.id, rsvpId: own.id })).body.error).toBe("This guest is not checked in to this list.");
  });

  it("on a per-day event, undoes only today's check-in the station made", async () => {
    const event = await makeEvent({ dailyCheckIn: true });
    const person = await guest(event.id);
    expect((await asStation(event, { action: "checkInRsvp", rsvpId: person.id })).status).toBe(200);
    const today = await prisma.rsvpDayCheckIn.findFirstOrThrow({ where: { rsvpId: person.id }, select: { day: true } });
    await prisma.rsvpDayCheckIn.update({ where: { rsvpId_day: { rsvpId: person.id, day: today.day } }, data: { source: "online" } });
    expect((await asStation(event, { action: "undo", rsvpId: person.id })).body.error).toBe(STATION_UNDO_REFUSED);
    await prisma.rsvpDayCheckIn.update({ where: { rsvpId_day: { rsvpId: person.id, day: today.day } }, data: { source: "venue-station" } });
    expect((await asStation(event, { action: "undo", rsvpId: person.id })).status).toBe(200);
  });
});

describe("offline sync after an undo", () => {
  it("does not re-apply a queued check-in that staff undid after it was scanned", async () => {
    const event = await makeEvent({ pin: false });
    const person = await guest(event.id);
    const scannedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const queue = { organisationSlug: orgSlug, eventId: event.id, checkIns: [{ rsvpId: person.id, clientMutationId: `m-${suffix}-1`, checkedInAt: scannedAt }] };
    expect(await syncOfflineCheckInsForUser(users.owner, queue)).toMatchObject({ ok: true, data: { syncedIds: [person.id] } });
    expect(await undoCheckInForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id, rsvpId: person.id })).toMatchObject({ ok: true });
    // The same queue sent again (a lost reply), or synced late.
    // Settled (the web desk drops it from its queue) and reported with the reason.
    expect(await syncOfflineCheckInsForUser(users.owner, queue)).toEqual({ ok: true, data: { syncedIds: [], alreadyCheckedInIds: [], completedMutationIds: [`m-${suffix}-1`], failed: [{ rsvpId: person.id, clientMutationId: `m-${suffix}-1`, error: OFFLINE_CHECK_IN_UNDONE_LATER }] } });
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: person.id } })).checkedInAt).toBeNull();
    // A scan made after the undo still counts.
    const later = { ...queue, checkIns: [{ rsvpId: person.id, clientMutationId: `m-${suffix}-2`, checkedInAt: new Date().toISOString() }] };
    expect(await syncOfflineCheckInsForUser(users.owner, later)).toMatchObject({ ok: true, data: { syncedIds: [person.id] } });
  });

  it("on a per-day event, compares only with the undo of the same day", async () => {
    const event = await makeEvent({ pin: false, dailyCheckIn: true });
    const days = eventCheckInDays(event);
    const person = await guest(event.id);
    const firstDayScan = new Date(event.startDateTime.getTime() + 60 * 60_000).toISOString();
    const secondDayScan = new Date(Date.now() - 60_000).toISOString();
    const item = (tag: string, checkedInAt: string, day: string) => ({ rsvpId: person.id, clientMutationId: `d-${tag}-${suffix}`, checkedInAt, day });
    const sync = (...checkIns: ReturnType<typeof item>[]) => syncOfflineCheckInsForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id, checkIns });
    expect(await sync(item("1", firstDayScan, days[0]!.date))).toMatchObject({ ok: true, data: { syncedIds: [person.id] } });
    expect(await undoCheckInForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id, rsvpId: person.id, day: days[0]!.date })).toMatchObject({ ok: true });
    const result = await sync(item("2", firstDayScan, days[0]!.date), item("3", secondDayScan, days[1]!.date));
    expect(result).toMatchObject({ ok: true, data: { syncedIds: [person.id], completedMutationIds: [`d-2-${suffix}`, `d-3-${suffix}`], failed: [{ rsvpId: person.id, clientMutationId: `d-2-${suffix}`, day: days[0]!.date, error: OFFLINE_CHECK_IN_UNDONE_LATER }] } });
  });
});
