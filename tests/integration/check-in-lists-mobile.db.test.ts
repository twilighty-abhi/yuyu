import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ContentVisibility, EventPermission, EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";

/*
 * Check-in lists and room mode in the mobile API (contract 1.9.0,
 * docs/SESSION_CHECK_IN.md): who may use them, cross-tenant and cross-event
 * ids, the list rules through the shared core, the room chosen on the
 * server, the recorded sources, and DTOs without ticket tokens.
 */

// Never let an ambient Redis or base URL leak into this suite.
process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": `198.51.100.${Math.floor(Math.random() * 250)}` }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
const published = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ticketCheckInEvents", () => ({ publishTicketCheckedIn: published }));

import { prisma } from "@/lib/db";
import { setSessionCheckInForUser } from "@/lib/core/sessionCheckIn";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { checkInListsDtoSchema, errorEnvelopeSchema, listCheckInResultSchema, listLookupDtoSchema, listRosterDtoSchema, successEnvelope } from "@/lib/mobile/schemas";
import { POST as login } from "@/app/api/mobile/v1/auth/login/route";
import { GET as lists } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/lists/route";
import { POST as listCheckIn } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/lists/[listId]/route";
import { POST as listUndo } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/lists/[listId]/undo/route";
import { GET as listLookup } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/lists/[listId]/lookup/route";
import { GET as listGuests } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/lists/[listId]/guests/route";
import { POST as roomCheckIn } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/rooms/[trackId]/route";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const PASSWORD = "correct horse battery staple";
const email = (name: string) => `${name}-${suffix}@example.test`;
const ids = {
  orgA: "", orgB: "", event: "", otherEvent: "", eventB: "",
  owner: "", checker: "", editor: "", member: "", ownerB: "",
  swag: "", archived: "", entryOnly: "", otherList: "", listB: "",
  hall: "", quiet: "", otherTrack: "", keynote: "", workshop: "", later: "",
  ada: "", ben: "", wait: "", pending: "", stranger: "",
};
const slugs = { orgA: `mlist-a-${suffix}`, orgB: `mlist-b-${suffix}` };
const tokens: Record<string, string> = {};
const userIds: string[] = [];
let counter = 0;

const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
function post(token: string, body: unknown) {
  return new Request("https://yuyu.test/x", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
}
function get(token: string, query = "") {
  return new Request(`https://yuyu.test/x${query}`, { headers: { authorization: `Bearer ${token}` } });
}
const at = <T extends Record<string, string> = Record<never, string>>(extra: T = {} as T, orgSlug = slugs.orgA, eventId = ids.event) => params({ orgSlug, eventId, ...extra });

async function createUser(name: string) {
  const user = await prisma.user.create({ data: { email: email(name), name: `List ${name}`, emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) } });
  userIds.push(user.id);
  return user.id;
}

async function signIn(name: string) {
  const response = await login(
    new Request("https://yuyu.test/api/mobile/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: email(name), password: PASSWORD, deviceName: "Door phone", platform: "android" }) }),
    params({}),
  );
  expect(response.status).toBe(200);
  return (await response.json()).data.accessToken as string;
}

async function createEvent(organisationId: string, label: string) {
  const start = new Date(Date.now() - 2 * 60 * 60_000);
  const event = await prisma.event.create({
    data: {
      organisationId, title: `Lists ${label}`, slug: `lists-${label}-${suffix}`,
      startDateTime: start, endDateTime: new Date(start.getTime() + 10 * 60 * 60_000),
      timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  });
  return event.id;
}

async function guest(eventId: string, name: string, status: RsvpStatus = RsvpStatus.CONFIRMED, checkedInAt: Date | null = null) {
  const address = email(name.toLowerCase());
  return prisma.rSVP.create({ data: { eventId, guestName: name, guestEmail: address, attendeeKey: `guest:${address}`, status, checkedInAt } });
}

/** A published session `startMinutes` from now (negative: already started), lasting `length` minutes. */
async function session(eventId: string, trackId: string, title: string, startMinutes: number, length = 60) {
  counter += 1;
  const start = new Date(Date.now() + startMinutes * 60_000);
  const row = await prisma.eventSession.create({
    data: { eventId, trackId, title, slug: `s-${counter}-${suffix}`, startDateTime: start, endDateTime: new Date(start.getTime() + length * 60_000), visibility: ContentVisibility.PUBLISHED },
  });
  return row.id;
}

const sessionListId = async (sessionId: string) => (await prisma.checkInList.findUniqueOrThrow({ where: { sessionId } })).id;

beforeAll(async () => {
  const [orgA, orgB] = await Promise.all([
    prisma.organisation.create({ data: { name: "Mobile lists A", slug: slugs.orgA } }),
    prisma.organisation.create({ data: { name: "Mobile lists B", slug: slugs.orgB } }),
  ]);
  ids.orgA = orgA.id;
  ids.orgB = orgB.id;
  ids.owner = await createUser("owner");
  ids.checker = await createUser("checker");
  ids.editor = await createUser("editor");
  ids.member = await createUser("member");
  ids.ownerB = await createUser("ownerb");
  await prisma.membership.createMany({
    data: [
      { userId: ids.owner, organisationId: ids.orgA, role: "OWNER" },
      { userId: ids.member, organisationId: ids.orgA, role: "MEMBER" },
      { userId: ids.ownerB, organisationId: ids.orgB, role: "OWNER" },
    ],
  });
  ids.event = await createEvent(ids.orgA, "main");
  ids.otherEvent = await createEvent(ids.orgA, "other");
  ids.eventB = await createEvent(ids.orgB, "b");
  await prisma.eventCollaborator.createMany({
    data: [
      { userId: ids.checker, eventId: ids.event, permissions: [EventPermission.CHECK_IN] },
      { userId: ids.editor, eventId: ids.event, permissions: [EventPermission.EDIT_DETAILS] },
    ],
  });

  ids.swag = (await prisma.checkInList.create({ data: { eventId: ids.event, name: "Swag", sortOrder: 0 } })).id;
  ids.entryOnly = (await prisma.checkInList.create({ data: { eventId: ids.event, name: "Lunch", sortOrder: 1, requiresEntryCheckIn: true } })).id;
  ids.archived = (await prisma.checkInList.create({ data: { eventId: ids.event, name: "Old list", sortOrder: 2, archived: true } })).id;
  ids.otherList = (await prisma.checkInList.create({ data: { eventId: ids.otherEvent, name: "Other swag" } })).id;
  ids.listB = (await prisma.checkInList.create({ data: { eventId: ids.eventB, name: "Swag B" } })).id;

  ids.hall = (await prisma.eventScheduleTrack.create({ data: { eventId: ids.event, name: "Main Hall", sortOrder: 0 } })).id;
  ids.quiet = (await prisma.eventScheduleTrack.create({ data: { eventId: ids.event, name: "Quiet Room", sortOrder: 1 } })).id;
  ids.otherTrack = (await prisma.eventScheduleTrack.create({ data: { eventId: ids.otherEvent, name: "Other hall" } })).id;
  // Main Hall: a keynote that ended, a workshop running now, and nothing else. Quiet Room: one session later today.
  ids.keynote = await session(ids.event, ids.hall, "Opening keynote", -120, 60);
  ids.workshop = await session(ids.event, ids.hall, "Building with sensors", -10, 60);
  ids.later = await session(ids.event, ids.quiet, "Closing panel", 180, 45);
  const switched = await setSessionCheckInForUser(ids.owner, { organisationSlug: slugs.orgA, eventId: ids.event, enabled: true });
  expect(switched.ok).toBe(true);

  ids.ada = (await guest(ids.event, "Ada", RsvpStatus.CONFIRMED, new Date(Date.now() - 30 * 60_000))).id;
  ids.ben = (await guest(ids.event, "Ben")).id;
  ids.wait = (await guest(ids.event, "Wally", RsvpStatus.WAITLISTED)).id;
  ids.pending = (await guest(ids.event, "Penny", RsvpStatus.PENDING_APPROVAL)).id;
  ids.stranger = (await guest(ids.otherEvent, "Stranger")).id;

  for (const name of ["owner", "checker", "editor", "member", "ownerb"]) tokens[name] = await signIn(name);
});

afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB].filter(Boolean) } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("mobile check-in lists (contract 1.9.0)", () => {
  it("lists open lists, then session lists by live start, and rooms with the session open now", async () => {
    const response = await lists(get(tokens.checker!), at());
    expect(response.status).toBe(200);
    const body = successEnvelope(checkInListsDtoSchema).parse(await response.json());
    const keynoteList = await sessionListId(ids.keynote);
    const workshopList = await sessionListId(ids.workshop);
    const laterList = await sessionListId(ids.later);
    expect(body.data.lists.map((list) => list.id)).toEqual([ids.swag, ids.entryOnly, keynoteList, workshopList, laterList]);
    expect(body.data.lists[0]).toMatchObject({ name: "Swag", requiresEntryCheckIn: false, eventDay: null, session: null, collected: 0, eligible: 2 });
    // "Only after entry check-in": only Ada came through the door.
    expect(body.data.lists[1]).toMatchObject({ requiresEntryCheckIn: true, eligible: 1 });
    expect(body.data.lists[3]).toMatchObject({ name: "Building with sensors", requiresEntryCheckIn: true, session: { id: ids.workshop, trackId: ids.hall, trackName: "Main Hall" } });
    expect(body.data.rooms.map((room) => [room.name, room.current?.sessionId ?? null, room.next?.sessionId ?? null])).toEqual([
      ["Main Hall", ids.workshop, null],
      ["Quiet Room", null, ids.later],
    ]);
    expect(body.data.rooms[0]!.current).toMatchObject({ listId: workshopList, title: "Building with sensors" });
    expect(JSON.stringify(body)).not.toContain(ids.archived);
  });

  it("refuses people without check-in access and every id outside the caller's events", async () => {
    // A plain member and an EDIT_DETAILS-only co-organiser see the event but can't run its desk.
    expect((await lists(get(tokens.member!), at())).status).toBe(403);
    expect((await lists(get(tokens.editor!), at())).status).toBe(403);
    expect((await listCheckIn(post(tokens.editor!, { rsvpId: ids.ben }), at({ listId: ids.swag }))).status).toBe(403);
    // Another organisation's owner gets NOT_FOUND for this event, and this owner for theirs.
    expect((await lists(get(tokens.ownerb!), at())).status).toBe(404);
    expect((await listCheckIn(post(tokens.ownerb!, { rsvpId: ids.ben }), at({ listId: ids.swag }))).status).toBe(404);
    expect((await roomCheckIn(post(tokens.ownerb!, { rsvpId: ids.ben }), at({ trackId: ids.hall }))).status).toBe(404);
    expect((await listCheckIn(post(tokens.owner!, { rsvpId: ids.ben }), at({ listId: ids.listB }, slugs.orgB, ids.eventB))).status).toBe(404);
    // The checker's grant is for this event only.
    expect((await lists(get(tokens.checker!), at({}, slugs.orgA, ids.otherEvent))).status).toBe(404);
    // A list, room or guest of another event of the same organisation is NOT_FOUND here.
    const foreignList = await listCheckIn(post(tokens.checker!, { rsvpId: ids.ben }), at({ listId: ids.otherList }));
    expect(foreignList.status).toBe(404);
    expect((await listGuests(get(tokens.checker!), at({ listId: ids.listB }))).status).toBe(404);
    expect((await roomCheckIn(post(tokens.checker!, { rsvpId: ids.ben }), at({ trackId: ids.otherTrack }))).status).toBe(404);
    expect((await listCheckIn(post(tokens.checker!, { rsvpId: ids.stranger }), at({ listId: ids.swag }))).status).toBe(404);
    const stranger = await prisma.rSVP.findUniqueOrThrow({ where: { id: ids.stranger } });
    expect((await listCheckIn(post(tokens.checker!, { rawInput: stranger.checkInToken }), at({ listId: ids.swag }))).status).toBe(404);
    expect(await prisma.checkInListRecord.count({ where: { rsvpId: ids.stranger } })).toBe(0);
    // Nothing was written anywhere by the refused requests.
    expect(await prisma.checkInListRecord.count({ where: { list: { eventId: { in: [ids.event, ids.otherEvent, ids.eventB] } } } })).toBe(0);
  });

  it("checks in by scan and by search with the mobile sources, never touching entry or the live ticket", async () => {
    const ben = await prisma.rSVP.findUniqueOrThrow({ where: { id: ids.ben } });
    const scanned = await listCheckIn(post(tokens.checker!, { rawInput: `https://yuyu.test/ticket/${ben.checkInToken}` }), at({ listId: ids.swag }));
    expect(scanned.status).toBe(200);
    const scannedBody = await scanned.json();
    expect(JSON.stringify(scannedBody)).not.toContain(ben.checkInToken);
    const result = successEnvelope(listCheckInResultSchema).parse(scannedBody).data;
    expect(result).toMatchObject({ listId: ids.swag, listName: "Swag", rsvpId: ids.ben, alreadyCheckedIn: false, entryCheckedInAt: null, message: "Checked in to Swag" });
    expect(result).not.toHaveProperty("session");
    await expect(prisma.checkInListRecord.findFirstOrThrow({ where: { listId: ids.swag, rsvpId: ids.ben } })).resolves.toMatchObject({ source: "mobile-scan", actorUserId: ids.checker });

    const again = await listCheckIn(post(tokens.checker!, { rsvpId: ids.ben }), at({ listId: ids.swag }));
    expect((await again.json()).data).toMatchObject({ alreadyCheckedIn: true, checkedInAt: result.checkedInAt });
    expect(await prisma.checkInListRecord.count({ where: { listId: ids.swag, rsvpId: ids.ben } })).toBe(1);

    const picked = await listCheckIn(post(tokens.checker!, { rsvpId: ids.ada }), at({ listId: ids.entryOnly }));
    expect(picked.status).toBe(200);
    await expect(prisma.checkInListRecord.findFirstOrThrow({ where: { listId: ids.entryOnly, rsvpId: ids.ada } })).resolves.toMatchObject({ source: "mobile-manual" });

    // List check-ins never check anyone in at entry, write entry history or tear the live ticket.
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: ids.ben } })).checkedInAt).toBeNull();
    expect(await prisma.checkInEvent.count({ where: { rsvpId: { in: [ids.ben, ids.ada] } } })).toBe(0);
    expect(published).not.toHaveBeenCalled();
  });

  it("applies the list rules: entry first, waitlist override, pending refused, archived read-only", async () => {
    const notEntered = await listCheckIn(post(tokens.checker!, { rsvpId: ids.ben }), at({ listId: ids.entryOnly }));
    expect(notEntered.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await notEntered.json()).error).toMatchObject({ code: "CONFLICT", message: "Check this guest in at entry before marking them for Lunch." });

    const waitlisted = await listCheckIn(post(tokens.checker!, { rsvpId: ids.wait }), at({ listId: ids.swag }));
    expect(waitlisted.status).toBe(409);
    expect((await waitlisted.json()).error.code).toBe("NEEDS_FORCE");
    const forced = await listCheckIn(post(tokens.checker!, { rsvpId: ids.wait, force: true }), at({ listId: ids.swag }));
    expect(forced.status).toBe(200);
    expect((await forced.json()).data).toMatchObject({ rsvpId: ids.wait, status: "WAITLISTED", alreadyCheckedIn: false });

    const pending = await listCheckIn(post(tokens.checker!, { rsvpId: ids.pending, force: true }), at({ listId: ids.swag }));
    expect(pending.status).toBe(409);
    expect((await pending.json()).error.code).toBe("CONFLICT");

    const archived = await listCheckIn(post(tokens.checker!, { rsvpId: ids.ada }), at({ listId: ids.archived }));
    expect(archived.status).toBe(409);
    expect((await archived.json()).error.message).toBe("This list is archived and read-only.");

    // Exactly one of rawInput and rsvpId; unknown fields are refused.
    expect((await listCheckIn(post(tokens.checker!, {}), at({ listId: ids.swag }))).status).toBe(400);
    expect((await listCheckIn(post(tokens.checker!, { rsvpId: ids.ada, rawInput: "abc" }), at({ listId: ids.swag }))).status).toBe(400);
    expect((await listCheckIn(post(tokens.checker!, { rsvpId: ids.ada, day: "2031-01-01" }), at({ listId: ids.swag }))).status).toBe(400);
  });

  it("undoes a list check-in once, with the mobile source in the history", async () => {
    const undone = await listUndo(post(tokens.checker!, { rsvpId: ids.wait }), at({ listId: ids.swag }));
    expect(undone.status).toBe(200);
    await expect(undone.json()).resolves.toEqual({ ok: true, data: null });
    expect(await prisma.checkInListRecord.count({ where: { listId: ids.swag, rsvpId: ids.wait } })).toBe(0);
    await expect(prisma.checkInListEvent.findFirstOrThrow({ where: { listId: ids.swag, rsvpId: ids.wait, action: "CHECK_IN_UNDONE" } })).resolves.toMatchObject({ source: "mobile-manual", actorUserId: ids.checker });
    const twice = await listUndo(post(tokens.checker!, { rsvpId: ids.wait }), at({ listId: ids.swag }));
    expect(twice.status).toBe(409);
    expect((await listUndo(post(tokens.checker!, { rsvpId: ids.stranger }), at({ listId: ids.swag }))).status).toBe(404);
    expect((await listUndo(post(tokens.ownerb!, { rsvpId: ids.ben }), at({ listId: ids.swag }))).status).toBe(404);
    expect(await prisma.checkInListRecord.count({ where: { listId: ids.swag, rsvpId: ids.ben } })).toBe(1);
  });

  it("searches and pages a list's guests without ticket tokens", async () => {
    const ben = await prisma.rSVP.findUniqueOrThrow({ where: { id: ids.ben } });
    const found = await listLookup(get(tokens.checker!, "?q=Ben"), at({ listId: ids.swag }));
    expect(found.status).toBe(200);
    const foundBody = await found.json();
    expect(JSON.stringify(foundBody)).not.toContain(ben.checkInToken);
    const rows = successEnvelope(listLookupDtoSchema).parse(foundBody).data.rows;
    expect(rows).toEqual([expect.objectContaining({ rsvpId: ids.ben, displayName: "Ben", entryCheckedInAt: null, listCheckedInAt: expect.any(String) })]);
    expect((await listLookup(get(tokens.checker!, "?q=B"), at({ listId: ids.swag }))).status).toBe(400);
    // Wildcards are literal.
    expect((await (await listLookup(get(tokens.checker!, "?q=%25%25"), at({ listId: ids.swag }))).json()).data.rows).toEqual([]);

    const page = await listGuests(get(tokens.checker!), at({ listId: ids.swag }));
    expect(page.status).toBe(200);
    const pageBody = successEnvelope(listRosterDtoSchema).parse(await page.json()).data;
    expect(pageBody.counts).toEqual({ all: 2, collected: 1, notCollected: 1 });
    expect(pageBody.guests.map((row) => [row.rsvpId, row.eligible, Boolean(row.listCheckedInAt)])).toEqual([
      [ids.ada, true, false],
      [ids.ben, true, true],
    ]);
    expect(pageBody.nextCursor).toBeNull();
    const collected = successEnvelope(listRosterDtoSchema).parse(await (await listGuests(get(tokens.checker!, "?filter=collected"), at({ listId: ids.swag }))).json()).data;
    expect(collected.guests.map((row) => row.rsvpId)).toEqual([ids.ben]);
    expect((await listGuests(get(tokens.checker!, "?cursor=not-a-cursor"), at({ listId: ids.swag }))).status).toBe(400);
    expect((await listGuests(get(tokens.checker!, "?filter=everyone"), at({ listId: ids.swag }))).status).toBe(400);
  });

  it("room mode checks in to the session the server finds open, and says when nothing is", async () => {
    const workshopList = await sessionListId(ids.workshop);
    // Entry check-in comes first on session lists by default.
    const notEntered = await roomCheckIn(post(tokens.checker!, { rsvpId: ids.ben }), at({ trackId: ids.hall }));
    expect(notEntered.status).toBe(409);

    const ada = await prisma.rSVP.findUniqueOrThrow({ where: { id: ids.ada } });
    const scanned = await roomCheckIn(post(tokens.checker!, { rawInput: ada.checkInToken }), at({ trackId: ids.hall }));
    expect(scanned.status).toBe(200);
    const body = await scanned.json();
    expect(JSON.stringify(body)).not.toContain(ada.checkInToken);
    expect(successEnvelope(listCheckInResultSchema).parse(body).data).toMatchObject({
      listId: workshopList,
      listName: "Building with sensors",
      rsvpId: ids.ada,
      alreadyCheckedIn: false,
      session: { id: ids.workshop, title: "Building with sensors" },
    });
    await expect(prisma.checkInListRecord.findFirstOrThrow({ where: { listId: workshopList, rsvpId: ids.ada } })).resolves.toMatchObject({ source: "mobile-scan" });
    // The ended keynote got nothing.
    expect(await prisma.checkInListRecord.count({ where: { listId: await sessionListId(ids.keynote) } })).toBe(0);

    const idle = await roomCheckIn(post(tokens.checker!, { rsvpId: ids.ada }), at({ trackId: ids.quiet }));
    expect(idle.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await idle.json()).error).toEqual({ code: "NO_SESSION", message: "Nothing is open in Quiet Room right now. Next: Closing panel." });

    // Undo goes through the list the result named.
    expect((await listUndo(post(tokens.checker!, { rsvpId: ids.ada }), at({ listId: workshopList }))).status).toBe(200);
    expect(await prisma.checkInListRecord.count({ where: { listId: workshopList } })).toBe(0);
  });

  it("counts events whose lists were used from the app on the Adoption page", async () => {
    const recent = async () => (await loadFeatureAdoption()).features.find((row) => row.key === "listsInApp")?.recent ?? 0;
    const before = await recent();
    // A web check-in to the other event's list doesn't count; one from the app does.
    await prisma.checkInListRecord.create({ data: { listId: ids.otherList, rsvpId: ids.stranger, source: "online" } });
    await prisma.checkInListEvent.create({ data: { listId: ids.otherList, rsvpId: ids.stranger, action: "CHECKED_IN", source: "online" } });
    expect(await recent()).toBe(before);
    await prisma.checkInListRecord.deleteMany({ where: { listId: ids.otherList } });
    await prisma.checkInListEvent.deleteMany({ where: { listId: ids.otherList } });
    expect((await listCheckIn(post(tokens.owner!, { rsvpId: ids.stranger }), at({ listId: ids.otherList }, slugs.orgA, ids.otherEvent))).status).toBe(200);
    expect(await recent()).toBe(before + 1);
    // Undoing the app check-in, or the guest being checked in again on the web, keeps the event counted.
    expect((await listUndo(post(tokens.owner!, { rsvpId: ids.stranger }), at({ listId: ids.otherList }, slugs.orgA, ids.otherEvent))).status).toBe(200);
    expect(await prisma.checkInListRecord.count({ where: { listId: ids.otherList } })).toBe(0);
    expect(await recent()).toBe(before + 1);
    await prisma.checkInListRecord.create({ data: { listId: ids.otherList, rsvpId: ids.stranger, source: "online" } });
    expect(await recent()).toBe(before + 1);
  });
});
