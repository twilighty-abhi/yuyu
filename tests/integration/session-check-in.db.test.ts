import { randomUUID } from "node:crypto";
import { ContentVisibility, EventPermission, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }),
  headers: async () => new Headers({ "x-real-ip": "203.0.113.9" }),
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  getClientIpFromHeaders: () => "203.0.113.9",
}));

import { prisma } from "@/lib/db";
import {
  checkInToRoomForUser,
  setCheckInListStationForUser,
  setSessionCheckInForUser,
  setStationSessionCheckInForUser,
  syncSessionCheckInLists,
} from "@/lib/core/sessionCheckIn";
import { checkInToListForUser, createCheckInListForUser, reorderCheckInListsForUser, updateCheckInListForUser } from "@/lib/core/checkinLists";
import { checkInByRsvpIdForUser } from "@/lib/core/checkin";
import { deleteRsvpForUser, restoreRsvpForUser } from "@/lib/core/rsvpAdmin";
import { MAX_CHECK_IN_LISTS } from "@/lib/checkInLists";
import { saveSession } from "@/app/actions/event-website";
import { loadSessionAttendance } from "@/lib/eventDashboard/sessionAttendance";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { POST as stationListsPost } from "@/app/api/check-in/station/lists/route";

/*
 * Session check-in (docs/SESSION_CHECK_IN.md): session lists kept in step
 * with the switch and the programme, room mode at the desk and the PIN door
 * station, who may change what, and the analytics read model.
 */

const suffix = randomUUID().replaceAll("-", "");
const ids = { orgA: "", orgB: "", owner: "", admin: "", member: "", editor: "", checker: "", scheduler: "", ownerB: "" };
let orgASlug = "";
let orgBSlug = "";
const userIds: string[] = [];
let counter = 0;
const PIN_HASH = "$2a$12$placeholderplaceholderplaceholderplaceholderpla";

async function makeUser(label: string, membership?: { organisationId: string; role: MembershipRole }) {
  const user = await prisma.user.create({
    data: { email: `session-${label}-${suffix}@example.test`, name: `Session ${label}`, emailVerified: new Date(), ...(membership ? { memberships: { create: membership } } : {}) },
  });
  userIds.push(user.id);
  return user.id;
}

async function makeEvent(organisationId: string, label: string, extra: { pin?: boolean } = {}) {
  const start = new Date(Date.now() - 2 * 60 * 60 * 1000);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Sessions ${label}`,
      slug: `sessions-${label}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 10 * 60 * 60 * 1000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      checkInStationPinHash: extra.pin ? PIN_HASH : null,
      page: { create: { isPublished: true, agendaEnabled: true } },
    },
  });
}

async function makeTrack(eventId: string, name: string, sortOrder = 0) {
  return prisma.eventScheduleTrack.create({ data: { eventId, name, sortOrder } });
}

/** A session `startMinutes` from now (negative: already started), lasting `length` minutes. */
async function makeSession(eventId: string, trackId: string, title: string, startMinutes: number, length = 60, visibility: ContentVisibility = ContentVisibility.PUBLISHED, delayMinutes = 0) {
  counter += 1;
  const start = new Date(Date.now() + startMinutes * 60_000);
  return prisma.eventSession.create({
    data: { eventId, trackId, title, slug: `s-${counter}-${suffix}`, startDateTime: start, endDateTime: new Date(start.getTime() + length * 60_000), visibility, delayMinutes },
  });
}

async function makeRsvp(eventId: string, status: RsvpStatus = RsvpStatus.CONFIRMED) {
  counter += 1;
  const email = `guest-${counter}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${email}`, guestEmail: email, guestName: `Guest ${counter}`, status } });
}

const sessionLists = (eventId: string) => prisma.checkInList.findMany({ where: { eventId, sessionId: { not: null } }, orderBy: { createdAt: "asc" } });

beforeAll(async () => {
  orgASlug = `session-a-${suffix}`;
  orgBSlug = `session-b-${suffix}`;
  ids.orgA = (await prisma.organisation.create({ data: { name: "Sessions A", slug: orgASlug } })).id;
  ids.orgB = (await prisma.organisation.create({ data: { name: "Sessions B", slug: orgBSlug } })).id;
  ids.owner = await makeUser("owner", { organisationId: ids.orgA, role: MembershipRole.OWNER });
  ids.admin = await makeUser("admin", { organisationId: ids.orgA, role: MembershipRole.ADMIN });
  ids.member = await makeUser("member", { organisationId: ids.orgA, role: MembershipRole.MEMBER });
  ids.editor = await makeUser("editor");
  ids.checker = await makeUser("checker");
  ids.scheduler = await makeUser("scheduler");
  ids.ownerB = await makeUser("owner-b", { organisationId: ids.orgB, role: MembershipRole.OWNER });
});

afterAll(async () => {
  stationCookie.value = "";
  identity.id = "";
  await prisma.organisation.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("tracking attendance at sessions", () => {
  it("creates one list per published session with entry required, and follows publication, titles and the switch", async () => {
    const event = await makeEvent(ids.orgA, "sync");
    const ref = { organisationSlug: orgASlug, eventId: event.id };
    const hall = await makeTrack(event.id, "Main Hall");
    const keynote = await makeSession(event.id, hall.id, "Keynote", 60);
    const lunchOne = await makeSession(event.id, hall.id, "Lunch", 180);
    const lunchTwo = await makeSession(event.id, hall.id, "Lunch", 24 * 60);
    const draft = await makeSession(event.id, hall.id, "Draft talk", 300, 60, ContentVisibility.DRAFT);
    // An organiser's own list may share a session's title.
    expect(await createCheckInListForUser(ids.owner, { ...ref, name: "Lunch" })).toMatchObject({ ok: true });

    const on = await setSessionCheckInForUser(ids.owner, { ...ref, enabled: true });
    expect(on).toMatchObject({ ok: true, data: { sessionCheckIn: true, sync: { created: 3, capped: false } } });
    let lists = await sessionLists(event.id);
    expect(lists.map((list) => list.sessionId).sort()).toEqual([keynote.id, lunchOne.id, lunchTwo.id].sort());
    expect(lists.every((list) => list.requiresEntryCheckIn && !list.archived && !list.stationEnabled && list.sortOrder === 0)).toBe(true);
    expect(lists.filter((list) => list.name === "Lunch")).toHaveLength(2);
    expect(await prisma.checkInList.count({ where: { sessionId: draft.id } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { targetId: event.id, action: "SESSION_CHECK_IN_ENABLED" } })).toBe(1);

    // Publishing, renaming and hiding through the programme editor keep the lists in step.
    identity.id = ids.owner;
    const base = { ...ref, descriptionHtml: "", type: "Talk", trackId: hall.id, speakerIds: [], sortOrder: 0 };
    expect(await saveSession({ ...base, id: draft.id, title: "Now published", startDateTime: draft.startDateTime.toISOString(), endDateTime: draft.endDateTime.toISOString(), visibility: "PUBLISHED" })).toMatchObject({ ok: true });
    expect(await prisma.checkInList.findUnique({ where: { sessionId: draft.id } })).toMatchObject({ name: "Now published", archived: false, requiresEntryCheckIn: true });
    expect(await saveSession({ ...base, id: keynote.id, title: "Opening keynote", startDateTime: keynote.startDateTime.toISOString(), endDateTime: keynote.endDateTime.toISOString(), visibility: "HIDDEN" })).toMatchObject({ ok: true });
    expect(await prisma.checkInList.findUnique({ where: { sessionId: keynote.id } })).toMatchObject({ name: "Opening keynote", archived: true });
    const created = await saveSession({ ...base, title: "Brand new", startDateTime: new Date(Date.now() + 400 * 60_000).toISOString(), endDateTime: new Date(Date.now() + 460 * 60_000).toISOString(), visibility: "PUBLISHED" });
    expect(created).toMatchObject({ ok: true });
    expect(await prisma.checkInList.count({ where: { eventId: event.id, name: "Brand new", sessionId: { not: null } } })).toBe(1);
    identity.id = "";

    // A guest's check-in survives the switch going off and on again.
    const guest = await makeRsvp(event.id);
    const lunchList = await prisma.checkInList.findUniqueOrThrow({ where: { sessionId: lunchOne.id } });
    await prisma.checkInList.update({ where: { id: lunchList.id }, data: { requiresEntryCheckIn: false } });
    expect(await checkInToListForUser(ids.owner, { ...ref, listId: lunchList.id, rsvpId: guest.id })).toMatchObject({ ok: true });
    expect(await setSessionCheckInForUser(ids.owner, { ...ref, enabled: false })).toMatchObject({ ok: true, data: { sync: { archived: 4 } } });
    lists = await sessionLists(event.id);
    expect(lists.every((list) => list.archived)).toBe(true);
    expect(await prisma.checkInListRecord.count({ where: { listId: lunchList.id } })).toBe(1);
    // An archived event never gains lists from a programme change.
    identity.id = ids.owner;
    await saveSession({ ...base, title: "While off", startDateTime: new Date(Date.now() + 500 * 60_000).toISOString(), endDateTime: new Date(Date.now() + 560 * 60_000).toISOString(), visibility: "PUBLISHED" });
    identity.id = "";
    expect(await prisma.checkInList.count({ where: { eventId: event.id, name: "While off" } })).toBe(0);
    expect(await setSessionCheckInForUser(ids.owner, { ...ref, enabled: true })).toMatchObject({ ok: true, data: { sync: { restored: 4, created: 1 } } });
    expect(await prisma.checkInList.findUniqueOrThrow({ where: { id: lunchList.id } })).toMatchObject({ archived: false });
    expect(await prisma.checkInList.findUniqueOrThrow({ where: { sessionId: keynote.id } })).toMatchObject({ archived: true });

    // Deleting a session deletes its list and check-ins (cascade).
    await prisma.eventSession.delete({ where: { id: lunchOne.id } });
    expect(await prisma.checkInList.count({ where: { id: lunchList.id } })).toBe(0);
  });

  it("keeps session lists out of the organiser's own list rules", async () => {
    const event = await makeEvent(ids.orgA, "rules");
    const ref = { organisationSlug: orgASlug, eventId: event.id };
    const hall = await makeTrack(event.id, "Hall");
    await makeSession(event.id, hall.id, "Workshop", 30);
    await setSessionCheckInForUser(ids.owner, { ...ref, enabled: true });
    const [list] = await sessionLists(event.id);
    expect(await updateCheckInListForUser(ids.owner, { ...ref, listId: list!.id, name: "Renamed" })).toMatchObject({ ok: false, error: expect.stringContaining("Session lists follow the programme") });
    expect(await updateCheckInListForUser(ids.owner, { ...ref, listId: list!.id, archived: true })).toMatchObject({ ok: false });
    expect(await updateCheckInListForUser(ids.owner, { ...ref, listId: list!.id, requiresEntryCheckIn: false })).toMatchObject({ ok: true, data: { requiresEntryCheckIn: false, sessionId: expect.any(String) } });
    expect(await reorderCheckInListsForUser(ids.owner, { ...ref, listIds: [list!.id] })).toMatchObject({ ok: false, error: "List not found." });
    // The organiser's own first list starts at position 0, whatever session lists exist.
    expect(await createCheckInListForUser(ids.owner, { ...ref, name: "Swag" })).toMatchObject({ ok: true, data: { sortOrder: 0, sessionId: null } });
    expect(await setCheckInListStationForUser(ids.owner, { ...ref, listId: list!.id, stationEnabled: true })).toMatchObject({ ok: false });
    // The database refuses a session list marked for the station directly.
    await expect(prisma.checkInList.update({ where: { id: list!.id }, data: { stationEnabled: true } })).rejects.toThrow();
  });

  it("checks who may change the switches, and hides other organisations' events", async () => {
    const event = await makeEvent(ids.orgA, "perm");
    const ref = { organisationSlug: orgASlug, eventId: event.id };
    await prisma.eventCollaborator.createMany({
      data: [
        { eventId: event.id, userId: ids.editor, permissions: [EventPermission.EDIT_DETAILS] },
        { eventId: event.id, userId: ids.checker, permissions: [EventPermission.CHECK_IN] },
      ],
    });
    expect(await setSessionCheckInForUser(ids.editor, { ...ref, enabled: true })).toMatchObject({ ok: true });
    expect(await setSessionCheckInForUser(ids.admin, { ...ref, enabled: true })).toMatchObject({ ok: true });
    for (const actor of [ids.checker, ids.member]) {
      expect(await setSessionCheckInForUser(actor, { ...ref, enabled: false })).toMatchObject({ ok: false, error: "You do not have permission to manage check-in lists." });
    }
    expect(await setSessionCheckInForUser(ids.ownerB, { ...ref, enabled: false })).toEqual({ ok: false, error: "Event not found." });
    expect(await setSessionCheckInForUser(ids.ownerB, { ...ref, organisationSlug: orgBSlug, enabled: false })).toEqual({ ok: false, error: "Event not found." });
    expect(await setSessionCheckInForUser(null, { ...ref, enabled: false })).toEqual({ ok: false, error: "You must be signed in." });
    expect((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).sessionCheckIn).toBe(true);

    // Door-station switches need events.manage: an EDIT_DETAILS grant is not enough.
    const custom = await createCheckInListForUser(ids.owner, { ...ref, name: "Swag" });
    const listId = custom.ok ? custom.data!.id : "";
    for (const actor of [ids.editor, ids.member, ids.checker]) {
      expect(await setStationSessionCheckInForUser(actor, { ...ref, enabled: true })).toMatchObject({ ok: false, error: expect.stringContaining("manage every event") });
      expect(await setCheckInListStationForUser(actor, { ...ref, listId, stationEnabled: true })).toMatchObject({ ok: false, error: expect.stringContaining("manage every event") });
    }
    expect(await setStationSessionCheckInForUser(ids.ownerB, { ...ref, organisationSlug: orgBSlug, enabled: true })).toEqual({ ok: false, error: "Event not found." });
    expect(await setStationSessionCheckInForUser(ids.admin, { ...ref, enabled: true })).toEqual({ ok: true, data: { stationSessionCheckIn: true } });
    expect(await setCheckInListStationForUser(ids.admin, { ...ref, listId, stationEnabled: true })).toMatchObject({ ok: true, data: { stationEnabled: true } });
    expect(await prisma.auditEvent.count({ where: { organisationId: ids.orgA, action: { in: ["EVENT_STATION_SESSIONS_UPDATED", "CHECK_IN_LIST_STATION_UPDATED"] }, OR: [{ targetId: event.id }, { targetId: listId }] } })).toBe(2);
  });

  it("counts events tracking sessions on the Adoption page, apart from organisers' own lists", async () => {
    const event = await makeEvent(ids.orgA, "adoption");
    const hall = await makeTrack(event.id, "Hall");
    await makeSession(event.id, hall.id, "Talk", 30);
    const before = (await loadFeatureAdoption()).features;
    await setSessionCheckInForUser(ids.owner, { organisationSlug: orgASlug, eventId: event.id, enabled: true });
    const after = (await loadFeatureAdoption()).features;
    const recent = (rows: typeof before, key: string) => rows.find((row) => row.key === key)?.recent ?? 0;
    expect(recent(after, "sessionCheckIn")).toBe(recent(before, "sessionCheckIn") + 1);
    // A session list alone is not one of the organiser's own lists.
    expect(recent(after, "lists")).toBe(recent(before, "lists"));
  });

  it("never creates two lists for one session when syncs run at once", async () => {
    const event = await makeEvent(ids.orgA, "race");
    const hall = await makeTrack(event.id, "Hall");
    for (let index = 0; index < 5; index += 1) await makeSession(event.id, hall.id, `Talk ${index}`, 30 * index);
    await prisma.event.update({ where: { id: event.id }, data: { sessionCheckIn: true } });
    await Promise.all(Array.from({ length: 4 }, () => prisma.$transaction((tx) => syncSessionCheckInLists(tx, event.id))));
    expect(await prisma.checkInList.count({ where: { eventId: event.id } })).toBe(5);
  });

  it("restores a removed guest checked in to more lists than the organiser's own cap", async () => {
    const event = await makeEvent(ids.orgA, "undo-many");
    const ref = { organisationSlug: orgASlug, eventId: event.id };
    const hall = await makeTrack(event.id, "Hall");
    const sessionCount = MAX_CHECK_IN_LISTS + 2;
    for (let index = 0; index < sessionCount; index += 1) await makeSession(event.id, hall.id, `Talk ${index}`, 10 * index);
    expect(await setSessionCheckInForUser(ids.owner, { ...ref, enabled: true })).toMatchObject({ ok: true, data: { sync: { created: sessionCount } } });
    const own = await createCheckInListForUser(ids.owner, { ...ref, name: "Tote bag" });
    if (!own.ok || !own.data) throw new Error("list create failed");
    const lists = await prisma.checkInList.findMany({ where: { eventId: event.id }, select: { id: true } });
    expect(lists.length).toBeGreaterThan(MAX_CHECK_IN_LISTS);

    const guest = await makeRsvp(event.id);
    const at = new Date("2035-01-01T11:00:00.000Z");
    await prisma.checkInListRecord.createMany({
      data: lists.map((list, index) => ({ listId: list.id, rsvpId: guest.id, source: index === 0 ? "venue-station" : "online", checkedInAt: at })),
    });

    const removed = await deleteRsvpForUser(ids.owner, { ...ref, rsvpId: guest.id });
    if (!removed.ok || !removed.data) throw new Error("remove failed");
    expect(await prisma.checkInListRecord.count({ where: { rsvpId: guest.id } })).toBe(0);
    expect(await restoreRsvpForUser(ids.owner, { organisationSlug: orgASlug, undoId: removed.data.undoId })).toMatchObject({ ok: true });
    // The restored registration is a new row; its records come back on every list.
    const restored = await prisma.checkInListRecord.findMany({ where: { list: { eventId: event.id } }, select: { listId: true, source: true } });
    expect(restored).toHaveLength(lists.length);
    expect(restored.filter((record) => record.source === "venue-station")).toHaveLength(1);
  });
});

describe.sequential("room mode at the desk", () => {
  it("checks a scan into the session running in the room, entry first, with the right refusals", async () => {
    const event = await makeEvent(ids.orgA, "room");
    const other = await makeEvent(ids.orgB, "room-b");
    const ref = { organisationSlug: orgASlug, eventId: event.id };
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: ids.checker, permissions: [EventPermission.CHECK_IN] } });
    const hall = await makeTrack(event.id, "Main Hall");
    const studio = await makeTrack(event.id, "Studio", 1);
    const otherTrack = await makeTrack(other.id, "Elsewhere");
    // Running now: started 20 minutes ago; the next one opens in 10 minutes (starts in 25).
    const running = await makeSession(event.id, hall.id, "Running talk", -20, 45);
    const next = await makeSession(event.id, hall.id, "Next talk", 25, 60);
    await makeSession(event.id, studio.id, "Later in the studio", 120, 60);
    await setSessionCheckInForUser(ids.owner, { ...ref, enabled: true });
    const runningList = await prisma.checkInList.findUniqueOrThrow({ where: { sessionId: running.id } });

    const guest = await makeRsvp(event.id);
    const scan = { ...ref, trackId: hall.id, rawInput: guest.checkInToken };
    // Session lists need entry check-in first.
    expect(await checkInToRoomForUser(ids.checker, scan)).toMatchObject({ ok: false, error: expect.stringContaining("Check this guest in at entry") });
    expect(await checkInByRsvpIdForUser(ids.checker, { ...ref, rsvpId: guest.id })).toMatchObject({ ok: true });
    const done = await checkInToRoomForUser(ids.checker, scan);
    expect(done).toMatchObject({ ok: true, data: { listId: runningList.id, sessionId: running.id, sessionTitle: "Running talk", alreadyCheckedIn: false, message: "Checked in to Running talk" } });
    expect(await checkInToRoomForUser(ids.checker, scan)).toMatchObject({ ok: true, data: { alreadyCheckedIn: true } });
    expect(await prisma.checkInListRecord.findFirstOrThrow({ where: { listId: runningList.id, rsvpId: guest.id } })).toMatchObject({ source: "online", actorUserId: ids.checker });
    expect(await prisma.checkInListRecord.count({ where: { list: { sessionId: next.id } } })).toBe(0);

    // A room with nothing open says what is next; a room of another event is unknown.
    expect(await checkInToRoomForUser(ids.checker, { ...scan, trackId: studio.id })).toEqual({ ok: false, error: "Nothing is open in Studio right now. Next: Later in the studio.", code: "NO_SESSION" });
    expect(await checkInToRoomForUser(ids.checker, { ...scan, trackId: otherTrack.id })).toEqual({ ok: false, error: "Room not found." });
    // A ticket for another event, a member without the grant, another organisation.
    const stranger = await makeRsvp(other.id);
    expect(await checkInToRoomForUser(ids.checker, { ...scan, rawInput: stranger.checkInToken })).toMatchObject({ ok: false, error: "This ticket is not for this event." });
    expect(await checkInToRoomForUser(ids.member, scan)).toMatchObject({ ok: false, error: "You do not have permission to operate check-in." });
    expect(await checkInToRoomForUser(ids.ownerB, { ...scan, organisationSlug: orgBSlug })).toEqual({ ok: false, error: "Event not found." });

    // A live delay keeps the running session open past its planned end.
    await prisma.eventSession.update({ where: { id: running.id }, data: { delayMinutes: 0, startDateTime: new Date(Date.now() - 70 * 60_000), endDateTime: new Date(Date.now() - 5 * 60_000) } });
    await prisma.eventSession.update({ where: { id: next.id }, data: { startDateTime: new Date(Date.now() + 120 * 60_000), endDateTime: new Date(Date.now() + 180 * 60_000) } });
    const late = await makeRsvp(event.id);
    await checkInByRsvpIdForUser(ids.owner, { ...ref, rsvpId: late.id });
    expect(await checkInToRoomForUser(ids.owner, { ...scan, rawInput: late.checkInToken })).toMatchObject({ ok: false, code: "NO_SESSION" });
    await prisma.eventSession.update({ where: { id: running.id }, data: { delayMinutes: 15 } });
    // The ticket's check-in code (what its QR holds) works in room mode like the ticket token of an older QR.
    expect(await checkInToRoomForUser(ids.owner, { ...scan, rawInput: late.scanCode })).toMatchObject({ ok: true, data: { sessionId: running.id } });
    expect(await checkInToRoomForUser(ids.owner, { ...scan, rawInput: late.checkInToken })).toMatchObject({ ok: true, data: { sessionId: running.id } });
    expect(await checkInToRoomForUser(ids.checker, { ...scan, rawInput: stranger.scanCode })).toMatchObject({ ok: false, error: "This ticket is not for this event." });

    // The waitlist needs the Override, as at entry.
    const waiting = await makeRsvp(event.id, RsvpStatus.WAITLISTED);
    await prisma.checkInList.update({ where: { id: runningList.id }, data: { requiresEntryCheckIn: false } });
    expect(await checkInToRoomForUser(ids.owner, { ...scan, rawInput: waiting.checkInToken })).toMatchObject({ ok: false, needsForce: true });
    expect(await checkInToRoomForUser(ids.owner, { ...scan, rawInput: waiting.checkInToken, force: true })).toMatchObject({ ok: true });
  });
});

describe.sequential("lists and rooms at the PIN door station", () => {
  async function stationCall(event: { id: string; slug: string; checkInStationSecretVersion: number }, body: Record<string, unknown>, organisationSlug = orgASlug) {
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    const response = await stationListsPost(new Request("https://events.example.test/api/check-in/station/lists", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug, eventSlug: event.slug, ...body }) }));
    return { status: response.status, body: await response.json() };
  }

  it("reaches only the lists and rooms an admin allowed, scans only, and records the station", async () => {
    const event = await makeEvent(ids.orgA, "station", { pin: true });
    const otherEvent = await makeEvent(ids.orgA, "station-other", { pin: true });
    const ref = { organisationSlug: orgASlug, eventId: event.id };
    const hall = await makeTrack(event.id, "Main Hall");
    await makeSession(event.id, hall.id, "Now on", -10, 60);
    await setSessionCheckInForUser(ids.owner, { ...ref, enabled: true });
    const swag = await createCheckInListForUser(ids.owner, { ...ref, name: "Swag" });
    const swagId = swag.ok ? swag.data!.id : "";
    const otherList = await createCheckInListForUser(ids.owner, { organisationSlug: orgASlug, eventId: otherEvent.id, name: "Elsewhere" });
    const otherListId = otherList.ok ? otherList.data!.id : "";
    await setCheckInListStationForUser(ids.owner, { organisationSlug: orgASlug, eventId: otherEvent.id, listId: otherListId, stationEnabled: true });
    const guest = await makeRsvp(event.id);
    await checkInByRsvpIdForUser(ids.owner, { ...ref, rsvpId: guest.id });

    // Nothing allowed yet.
    expect(await stationCall(event, { action: "checkIn", listId: swagId, rawInput: guest.checkInToken })).toMatchObject({ status: 409, body: { ok: false, error: "This list isn't open at the door station." } });
    expect(await stationCall(event, { action: "checkIn", trackId: hall.id, rawInput: guest.checkInToken })).toMatchObject({ status: 409, body: { ok: false } });
    // Another event's allowed list is never reachable through this station.
    expect(await stationCall(event, { action: "checkIn", listId: otherListId, rawInput: guest.checkInToken })).toMatchObject({ status: 409 });
    // Another event's ticket reads as unknown at the station.
    const stranger = await makeRsvp(otherEvent.id);
    await setCheckInListStationForUser(ids.owner, { ...ref, listId: swagId, stationEnabled: true });
    expect(await stationCall(event, { action: "checkIn", listId: swagId, rawInput: stranger.checkInToken })).toMatchObject({ status: 409, body: { error: "No matching ticket found." } });
    await setCheckInListStationForUser(ids.owner, { ...ref, listId: swagId, stationEnabled: false });
    // An RSVP id instead of a scan is refused outright.
    expect(await stationCall(event, { action: "checkIn", listId: swagId, rsvpId: guest.id })).toMatchObject({ status: 400 });

    await setCheckInListStationForUser(ids.owner, { ...ref, listId: swagId, stationEnabled: true });
    await setStationSessionCheckInForUser(ids.owner, { ...ref, enabled: true });
    const swagScan = await stationCall(event, { action: "checkIn", listId: swagId, rawInput: guest.checkInToken });
    expect(swagScan).toMatchObject({ status: 200, body: { ok: true, data: { listId: swagId, listName: "Swag", displayName: guest.guestName, alreadyCheckedIn: false, sessionTitle: null } } });
    expect(JSON.stringify(swagScan.body)).not.toContain(guest.checkInToken);
    expect(JSON.stringify(swagScan.body)).not.toContain(guest.guestEmail!);
    const roomScan = await stationCall(event, { action: "checkIn", trackId: hall.id, rawInput: guest.scanCode });
    expect(roomScan).toMatchObject({ status: 200, body: { ok: true, data: { sessionTitle: "Now on", alreadyCheckedIn: false } } });
    expect(await prisma.checkInListRecord.findMany({ where: { rsvpId: guest.id }, select: { source: true, actorUserId: true } })).toEqual([
      { source: "venue-station", actorUserId: null },
      { source: "venue-station", actorUserId: null },
    ]);
    expect(await prisma.checkInListEvent.count({ where: { rsvpId: guest.id, source: "venue-station", action: "CHECKED_IN" } })).toBe(2);

    // Undo only on a list the station may use.
    const sessionListId = roomScan.body.data.listId as string;
    expect(await stationCall(event, { action: "undo", listId: sessionListId, rsvpId: guest.id })).toMatchObject({ status: 200, body: { ok: true } });
    await setStationSessionCheckInForUser(ids.owner, { ...ref, enabled: false });
    expect(await stationCall(event, { action: "undo", listId: swagId, rsvpId: guest.id })).toMatchObject({ status: 200 });
    await setCheckInListStationForUser(ids.owner, { ...ref, listId: swagId, stationEnabled: false });
    await checkInToListForUser(ids.owner, { ...ref, listId: swagId, rsvpId: guest.id });
    expect(await stationCall(event, { action: "undo", listId: swagId, rsvpId: guest.id })).toMatchObject({ status: 409 });
    expect(await prisma.checkInListRecord.count({ where: { listId: swagId, rsvpId: guest.id } })).toBe(1);
  });

  it("follows the station's waitlist setting and refuses without a valid proof", async () => {
    const event = await makeEvent(ids.orgA, "station-wait", { pin: true });
    const ref = { organisationSlug: orgASlug, eventId: event.id };
    const swag = await createCheckInListForUser(ids.owner, { ...ref, name: "Swag" });
    const listId = swag.ok ? swag.data!.id : "";
    await setCheckInListStationForUser(ids.owner, { ...ref, listId, stationEnabled: true });
    const waiting = await makeRsvp(event.id, RsvpStatus.WAITLISTED);
    expect(await stationCall(event, { action: "checkIn", listId, rawInput: waiting.checkInToken, force: true })).toMatchObject({ status: 409, body: { error: expect.stringContaining("can't check in waitlisted guests") } });
    await prisma.event.update({ where: { id: event.id }, data: { stationCanOverrideCapacity: true } });
    expect(await stationCall(event, { action: "checkIn", listId, rawInput: waiting.checkInToken })).toMatchObject({ status: 409, body: { needsForce: true } });
    expect(await stationCall(event, { action: "checkIn", listId, rawInput: waiting.checkInToken, force: true })).toMatchObject({ status: 200, body: { ok: true } });

    // A proof for another event, a stale PIN version, or no station at all: one generic answer.
    const other = await makeEvent(ids.orgA, "station-x", { pin: true });
    stationCookie.value = createCheckInStationProof(other.id, other.checkInStationSecretVersion);
    const wrongProof = await stationListsPost(new Request("https://events.example.test/api/check-in/station/lists", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: orgASlug, eventSlug: event.slug, action: "checkIn", listId, rawInput: waiting.checkInToken }) }));
    expect(wrongProof.status).toBe(401);
    expect(await stationCall({ ...event, checkInStationSecretVersion: event.checkInStationSecretVersion + 1 }, { action: "checkIn", listId, rawInput: waiting.checkInToken })).toMatchObject({ status: 401, body: { error: "Station access has expired." } });
    expect(await stationCall(event, { action: "checkIn", listId, rawInput: waiting.checkInToken }, orgBSlug)).toMatchObject({ status: 401, body: { error: "Station access has expired." } });
    await prisma.event.update({ where: { id: event.id }, data: { checkInStationPinHash: null } });
    expect(await stationCall(event, { action: "checkIn", listId, rawInput: waiting.checkInToken })).toMatchObject({ status: 401, body: { error: "Station access has expired." } });
    stationCookie.value = "";
  });
});

describe("session attendance analytics", () => {
  it("counts check-ins per session against stars, leaving declined registrations out", async () => {
    const event = await makeEvent(ids.orgA, "analytics");
    const ref = { organisationSlug: orgASlug, eventId: event.id };
    const hall = await makeTrack(event.id, "Hall");
    const first = await makeSession(event.id, hall.id, "First", -30, 60);
    const second = await makeSession(event.id, hall.id, "Second", 60, 60);
    await setSessionCheckInForUser(ids.owner, { ...ref, enabled: true });
    const firstList = await prisma.checkInList.findUniqueOrThrow({ where: { sessionId: first.id } });
    await prisma.checkInList.update({ where: { id: firstList.id }, data: { requiresEntryCheckIn: false } });
    const starredCame = await makeRsvp(event.id);
    const starredAway = await makeRsvp(event.id);
    const unstarredCame = await makeRsvp(event.id);
    const declined = await makeRsvp(event.id, RsvpStatus.REJECTED);
    await prisma.agendaItem.createMany({ data: [starredCame, starredAway, declined].map((rsvp) => ({ rsvpId: rsvp.id, sessionId: first.id })) });
    for (const rsvp of [starredCame, unstarredCame]) await checkInToListForUser(ids.owner, { ...ref, listId: firstList.id, rsvpId: rsvp.id });

    const rows = await loadSessionAttendance(event.id, true);
    expect(rows.map((row) => row.sessionId)).toEqual([first.id, second.id]);
    expect(rows[0]).toMatchObject({ title: "First", trackName: "Hall", attended: 2, starred: 2, starredAttended: 1, archived: false });
    expect(rows[1]).toMatchObject({ attended: 0, starred: 0, starredAttended: 0 });
    const withoutAgenda = await loadSessionAttendance(event.id, false);
    expect(withoutAgenda[0]).toMatchObject({ attended: 2, starred: null, starredAttended: null });
    expect(JSON.stringify(rows)).not.toContain(starredCame.id);
  });
});
