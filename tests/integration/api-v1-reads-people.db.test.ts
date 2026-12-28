import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventStatus, RegistrationMode, RsvpStatus } from "@prisma/client";

// Never let an ambient Redis leak into this suite: the per-client limit counts in memory.
process.env.REDIS_URL = "";
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
// The routes share their files with the write handlers, which reach the core mutations and Auth.js.
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
// The feed's settling time, shortened by the one test that waits for it in real time.
const settle = vi.hoisted(() => ({ seconds: 60 }));
vi.mock("@/lib/api/v1/checkInFeed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/v1/checkInFeed")>();
  return { ...actual, get FEED_SETTLE_SECONDS() { return settle.seconds; } };
});

import { prisma } from "@/lib/db";
import { generateApiCredential } from "@/lib/api/v1/credentials";
import { getApiRegistration, listApiRegistrationFields, listApiRegistrations } from "@/lib/api/v1/registrations";
import { listApiCheckInChanges } from "@/lib/api/v1/checkIns";
import { decodeCursor, decodeFeedCursor, encodeCursor } from "@/lib/api/v1/pagination";
import { compareFeedPositions } from "@/lib/api/v1/checkInFeed";
import { commitCheckInProjection, commitCheckInProjectionTx, commitUndoCheckInProjection } from "@/lib/checkInMutations";
import { anonymiseRegistrations } from "@/lib/personalData/run";
import { GET as registrationsRoute } from "@/app/api/v1/events/[eventId]/registrations/route";
import { GET as registrationRoute } from "@/app/api/v1/events/[eventId]/registrations/[registrationId]/route";
import { GET as fieldsRoute } from "@/app/api/v1/events/[eventId]/registration-fields/route";
import { GET as checkInsRoute } from "@/app/api/v1/events/[eventId]/check-ins/route";
import { GET as participantsRoute } from "@/app/api/v1/events/[eventId]/participants/route";

/*
 * Machine API reads with personal data (docs/API.md): registrations in every
 * status with opt-in contact details, answers and attendance, the question
 * list, and check-in changes since a cursor. Each part has its own scope,
 * every read is tenant-bound, and no token, user id, staff member or
 * guardian consent is ever returned.
 */

const suffix = randomUUID().replace(/-/g, "");
const PARENT_EMAIL = `parent-${suffix}@example.test`;
const ACCOUNT_EMAIL = `account-${suffix}@example.test`;
// Guardian consent as stored on the child's registration. Both values are
// distinctive on purpose: the responses are searched for them as text, and a
// short value such as "v1" also turns up by chance inside generated ids.
const CONSENT_VERSION = "guardian-consent-wording-sentinel";
const CONSENT_AT = "2029-12-24T07:08:09.123Z";
let orgA = "";
let orgB = "";
let eventId = "";
let teamEventId = "";
let eventB = "";
let staffUserId = "";
let accountUserId = "";
const ids: Record<string, string> = {};
const tokens: string[] = [];
const credentials: Record<string, string> = {};

const base = { startDateTime: new Date("2030-03-01T09:00:00Z"), endDateTime: new Date("2030-03-01T18:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED };

async function client(name: string, scopes: string[], organisationId = orgA) {
  const apiClient = await prisma.apiClient.create({ data: { organisationId, name, scopes: { create: scopes.map((scope) => ({ scope })) } } });
  const id = `cr${randomUUID().replace(/-/g, "").slice(0, 30)}`;
  const credential = generateApiCredential(id);
  await prisma.apiCredential.create({ data: { id, apiClientId: apiClient.id, name: "Primary", secretHash: credential.secretHash } });
  credentials[name] = credential.token;
}

function call<P extends Record<string, string>>(
  route: (request: Request, context: { params: Promise<P> }) => Promise<Response>,
  path: string,
  params: P,
  token: string,
) {
  return route(new Request(`https://yuyu.test${path}`, { headers: { Authorization: `Bearer ${token}` } }), { params: Promise.resolve(params) });
}

/** Moves every recorded time of this event's door log and removals back, as if time had passed. */
async function age(seconds: number) {
  await prisma.$executeRaw`
    UPDATE "CheckInEvent" ce SET "recordedAt" = ce."recordedAt" - make_interval(secs => ${seconds})
    FROM "RSVP" r WHERE r."id" = ce."rsvpId" AND r."eventId" = ${eventId}
  `;
  await prisma.$executeRaw`UPDATE "RsvpStatusChange" SET "occurredAt" = "occurredAt" - make_interval(secs => ${seconds}) WHERE "eventId" = ${eventId}`;
}

async function readAll(from: Parameters<typeof listApiCheckInChanges>[2]["from"], limit = 100) {
  const changes = [];
  let cursor = from;
  for (let page = 0; page < 20; page += 1) {
    const response = await listApiCheckInChanges(orgA, eventId, { limit, from: cursor });
    changes.push(...response!.data);
    cursor = decodeFeedCursor(response!.pagination.nextCursor);
    if (!response!.pagination.hasMore) break;
  }
  return { changes, cursor };
}

describe.sequential("machine API reads with personal data", () => {
  beforeAll(async () => {
    const [a, b] = await Promise.all([
      prisma.organisation.create({ data: { name: "API people A", slug: `api-people-a-${suffix}` } }),
      prisma.organisation.create({ data: { name: "API people B", slug: `api-people-b-${suffix}` } }),
    ]);
    orgA = a.id;
    orgB = b.id;
    const [staff, account] = await Promise.all([
      prisma.user.create({ data: { email: `staff-${suffix}@example.test`, name: `Door staff ${suffix}` } }),
      prisma.user.create({ data: { email: ACCOUNT_EMAIL, name: "Account Holder" } }),
    ]);
    staffUserId = staff.id;
    accountUserId = account.id;

    const [event, teamEvent, other] = await Promise.all([
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "People", slug: `people-${suffix}` } }),
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "Teams", slug: `people-teams-${suffix}`, registrationMode: RegistrationMode.TEAM, teamMaxSize: 4 } }),
      prisma.event.create({ data: { ...base, organisationId: orgB, title: "Other tenant", slug: `people-other-${suffix}` } }),
    ]);
    eventId = event.id;
    teamEventId = teamEvent.id;
    eventB = other.id;

    const form = await prisma.eventRegistrationForm.create({ data: { eventId } });
    const [size, diet, phone, first] = await Promise.all([
      prisma.eventRegistrationField.create({ data: { formId: form.id, key: "tshirt_size", label: "T-shirt size", type: "SELECT", required: true, options: ["S", "M", "L"], sortOrder: 0 } }),
      prisma.eventRegistrationField.create({ data: { formId: form.id, key: "dietary_needs", label: "Dietary needs", type: "MULTI_SELECT", options: ["Vegan", "Vegetarian", "No nuts"], settings: { allowOther: true }, sortOrder: 1, helpText: "Pick any." } }),
      prisma.eventRegistrationField.create({ data: { formId: form.id, key: "phone", label: "Phone", type: "PHONE", sortOrder: 2 } }),
      prisma.eventRegistrationField.create({ data: { formId: form.id, key: "first_time", label: "First time?", type: "CHECKBOX", sortOrder: 3 } }),
    ]);

    const created = (data: Parameters<typeof prisma.rSVP.create>[0]["data"]) => prisma.rSVP.create({ data, select: { id: true, checkInToken: true } });
    const guest = await created({ eventId, attendeeKey: `guest:${PARENT_EMAIL}`, guestEmail: PARENT_EMAIL, guestName: "Alex Example", status: RsvpStatus.CONFIRMED, createdAt: new Date("2030-02-01T10:00:00Z"),
      answers: { create: [
        { fieldId: size.id, valueText: "L" },
        { fieldId: diet.id, valueText: "No nuts" },
        { fieldId: diet.id, valueText: "Vegan" },
        { fieldId: phone.id, valueText: "+441632960001" },
        { fieldId: first.id, valueBool: true },
      ] } });
    const child = await created({ eventId, attendeeKey: `child:${guest.id}:1`, guestEmail: PARENT_EMAIL, guestName: "Sam Example", guardianRsvpId: guest.id, guardianName: "Alex Example", guardianEmail: PARENT_EMAIL, guardianConsentAt: new Date(CONSENT_AT), guardianConsentVersion: CONSENT_VERSION, status: RsvpStatus.CONFIRMED, createdAt: new Date("2030-02-01T10:00:00Z") });
    const withAccount = await created({ eventId, attendeeKey: `user:${accountUserId}`, userId: accountUserId, guestName: "Typed name", status: RsvpStatus.WAITLISTED, createdAt: new Date("2030-02-02T10:00:00Z") });
    const pending = await created({ eventId, attendeeKey: `guest:pending-${suffix}@example.test`, guestEmail: `pending-${suffix}@example.test`, guestName: "Pending Person", status: RsvpStatus.PENDING_APPROVAL, createdAt: new Date("2030-02-03T10:00:00Z") });
    const rejected = await created({ eventId, attendeeKey: `guest:rejected-${suffix}@example.test`, guestEmail: `rejected-${suffix}@example.test`, guestName: "Rejected Person", status: RsvpStatus.REJECTED, createdAt: new Date("2030-02-04T10:00:00Z") });
    const removable = await created({ eventId, attendeeKey: `guest:removable-${suffix}@example.test`, guestEmail: `removable-${suffix}@example.test`, guestName: "Removed Later", status: RsvpStatus.CONFIRMED, createdAt: new Date("2030-02-05T10:00:00Z") });
    const otherTenant = await created({ eventId: eventB, attendeeKey: `guest:b-${suffix}@example.test`, guestEmail: `b-${suffix}@example.test`, guestName: "Tenant B Person", status: RsvpStatus.CONFIRMED });
    const team = await prisma.team.create({ data: { eventId: teamEventId, name: "Lanterns", nameKey: `lanterns-${suffix}`, status: RsvpStatus.CONFIRMED, joinToken: `join-${suffix}`, manageTokenHash: `hash-${suffix}` } });
    const member = await created({ eventId: teamEventId, attendeeKey: `guest:member-${suffix}@example.test`, guestEmail: `member-${suffix}@example.test`, guestName: "Team Member", status: RsvpStatus.CONFIRMED, teamId: team.id });
    Object.assign(ids, { guest: guest.id, child: child.id, withAccount: withAccount.id, pending: pending.id, rejected: rejected.id, removable: removable.id, otherTenant: otherTenant.id, team: team.id, member: member.id });
    tokens.push(...[guest, child, withAccount, pending, rejected, removable, otherTenant, member].map((row) => row.checkInToken));

    await Promise.all([
      client("registrations", ["registrations:read"]),
      client("contact", ["registrations:read", "participants:contact:read"]),
      client("everything", ["registrations:read", "participants:contact:read", "participants:answers:read", "participants:attendance:read", "checkins:read"]),
      client("answersOnly", ["participants:answers:read"]),
      client("checkins", ["checkins:read"]),
      client("participants", ["participants:read", "participants:attendance:read"]),
      client("tenantB", ["registrations:read", "participants:contact:read", "participants:answers:read", "checkins:read"], orgB),
    ]);
  });

  afterAll(async () => {
    if (orgA) await prisma.organisation.delete({ where: { id: orgA } });
    if (orgB) await prisma.organisation.delete({ where: { id: orgB } });
    await prisma.user.deleteMany({ where: { id: { in: [staffUserId, accountUserId].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("lists registrations in every status, newest first, without contact details by default", async () => {
    const list = await listApiRegistrations(orgA, eventId, { limit: 50, cursor: null, includes: [] });
    expect(list?.data.map((row) => row.id)).toEqual([ids.removable, ids.rejected, ids.pending, ids.withAccount, ...[ids.guest, ids.child].sort().reverse()]);
    expect(list?.data.map((row) => row.status)).toEqual(expect.arrayContaining(["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL", "REJECTED"]));
    const serialized = JSON.stringify(list);
    for (const secret of [PARENT_EMAIL, ACCOUNT_EMAIL, accountUserId, "+441632960001", ...tokens, "Tenant B Person", "guardianConsent", CONSENT_VERSION, CONSENT_AT]) expect(serialized).not.toContain(secret);
    expect(list?.data.find((row) => row.id === ids.withAccount)?.displayName).toBe("Account Holder");
    expect(list?.data.find((row) => row.id === ids.child)).toMatchObject({ isChild: true, guardianRegistrationId: ids.guest, displayName: "Sam Example" });
    expect(list?.data.find((row) => row.id === ids.guest)).toMatchObject({ isChild: false, guardianRegistrationId: null, teamId: null, isCrew: false, isWalkIn: false });
    expect(list?.data[0]).not.toHaveProperty("contact");
    expect(list?.data[0]).not.toHaveProperty("answers");
    expect(list?.data[0]).not.toHaveProperty("checkedInAt");
  });

  it("filters by status and pages with the collection cursor", async () => {
    const waitlisted = await listApiRegistrations(orgA, eventId, { limit: 50, cursor: null, status: RsvpStatus.WAITLISTED, includes: [] });
    expect(waitlisted?.data.map((row) => row.id)).toEqual([ids.withAccount]);
    const first = await listApiRegistrations(orgA, eventId, { limit: 4, cursor: null, includes: [] });
    expect(first?.data).toHaveLength(4);
    const second = await listApiRegistrations(orgA, eventId, { limit: 4, cursor: decodeCursor(first?.pagination.nextCursor ?? undefined), includes: [] });
    expect(second?.data).toHaveLength(2);
    expect(second?.pagination.nextCursor).toBeNull();
    expect(new Set([...first!.data, ...second!.data].map((row) => row.id)).size).toBe(6);
  });

  it("adds contact details, answers by key and attendance only when asked", async () => {
    const list = await listApiRegistrations(orgA, eventId, { limit: 50, cursor: null, includes: ["contact", "answers", "attendance"] });
    const byId = new Map(list!.data.map((row) => [row.id, row]));
    expect(byId.get(ids.guest)).toMatchObject({
      contact: { email: PARENT_EMAIL, guardianName: null, guardianEmail: null },
      answers: { tshirt_size: "L", dietary_needs: ["Vegan", "No nuts"], phone: "+441632960001", first_time: true },
      checkedInAt: null,
    });
    expect(byId.get(ids.child)?.contact).toEqual({ email: PARENT_EMAIL, guardianName: "Alex Example", guardianEmail: PARENT_EMAIL });
    expect(byId.get(ids.child)?.answers).toEqual({});
    expect(byId.get(ids.withAccount)?.contact?.email).toBe(ACCOUNT_EMAIL);
    const serialized = JSON.stringify(list);
    for (const secret of [...tokens, accountUserId, "guardianConsent", CONSENT_VERSION, CONSENT_AT, `user:${accountUserId}`]) expect(serialized).not.toContain(secret);
  });

  it("reads one registration inside its event and organisation only", async () => {
    await expect(getApiRegistration(orgA, eventId, ids.pending!, ["contact"])).resolves.toMatchObject({ data: { id: ids.pending, status: "PENDING_APPROVAL", contact: { email: `pending-${suffix}@example.test` } } });
    await expect(getApiRegistration(orgA, eventId, ids.member!, [])).resolves.toBeNull();
    await expect(getApiRegistration(orgA, eventId, ids.otherTenant!, [])).resolves.toBeNull();
    await expect(getApiRegistration(orgB, eventId, ids.pending!, [])).resolves.toBeNull();
    await expect(getApiRegistration(orgA, teamEventId, ids.member!, [])).resolves.toMatchObject({ data: { teamId: ids.team } });
  });

  it("lists the registration questions in form order, keyed like the answers", async () => {
    const fields = await listApiRegistrationFields(orgA, eventId);
    expect(fields?.data.map((field) => field.key)).toEqual(["tshirt_size", "dietary_needs", "phone", "first_time"]);
    expect(fields?.data[1]).toEqual({ key: "dietary_needs", label: "Dietary needs", type: "MULTI_SELECT", required: false, options: ["Vegan", "Vegetarian", "No nuts"], allowOther: true, helpText: "Pick any." });
    expect(fields?.data[2]).toMatchObject({ type: "PHONE", options: null, allowOther: false });
    await expect(listApiRegistrationFields(orgA, teamEventId)).resolves.toEqual({ data: [] });
    await expect(listApiRegistrationFields(orgB, eventId)).resolves.toBeNull();
  });

  it("never returns an anonymised placeholder as an address", async () => {
    const rsvp = await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:gone-${suffix}@example.test`, guestEmail: `gone-${suffix}@example.test`, guestName: "Soon Gone", status: RsvpStatus.CONFIRMED, createdAt: new Date("2030-01-01T00:00:00Z") } });
    ids.anonymised = rsvp.id;
    await prisma.$transaction((tx) => anonymiseRegistrations(tx, [rsvp.id], new Date()));
    const read = await getApiRegistration(orgA, eventId, rsvp.id, ["contact"]);
    expect(read?.data.contact).toEqual({ email: null, guardianName: null, guardianEmail: null });
    expect(JSON.stringify(read)).not.toContain("anonymised.invalid");
    await prisma.rSVP.delete({ where: { id: rsvp.id } });
  });

  it("puts registrations and each optional part behind its own scope", async () => {
    const path = `/api/v1/events/${eventId}/registrations`;
    const refusals: Array<[string, string]> = [
      [path, credentials.answersOnly!],
      [path, credentials.checkins!],
      [path, credentials.participants!],
      [`${path}?include=contact`, credentials.registrations!],
      [`${path}?include=answers`, credentials.contact!],
      [`${path}?include=attendance`, credentials.contact!],
      [`${path}?include=contact,answers`, credentials.contact!],
    ];
    for (const [url, token] of refusals) {
      const response = await call(registrationsRoute, url, { eventId }, token);
      expect(response.status, url).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: { code: "INSUFFICIENT_SCOPE", message: expect.any(String) } });
    }
    const single = await call(registrationRoute, `${path}/${ids.guest}?include=answers`, { eventId, registrationId: ids.guest! }, credentials.contact!);
    expect(single.status).toBe(403);
    expect((await call(fieldsRoute, `/api/v1/events/${eventId}/registration-fields`, { eventId }, credentials.registrations!)).status).toBe(403);
    expect((await call(checkInsRoute, `/api/v1/events/${eventId}/check-ins`, { eventId }, credentials.registrations!)).status).toBe(403);

    const allowed = await call(registrationsRoute, `${path}?include=contact`, { eventId }, credentials.contact!);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("cache-control")).toBe("no-store");
    const body = await allowed.text();
    expect(body).toContain(PARENT_EMAIL);
    expect(body).not.toContain("+441632960001");
    expect((await call(fieldsRoute, `/api/v1/events/${eventId}/registration-fields`, { eventId }, credentials.answersOnly!)).status).toBe(200);
  });

  it("answers another organisation's ids exactly like missing ones", async () => {
    const token = credentials.tenantB!;
    const pairs: Array<[() => Promise<Response>, () => Promise<Response>]> = [
      [() => call(registrationsRoute, `/api/v1/events/${eventId}/registrations`, { eventId }, token), () => call(registrationsRoute, "/api/v1/events/missing/registrations", { eventId: "missing" }, token)],
      [() => call(registrationRoute, `/api/v1/events/${eventId}/registrations/${ids.guest}`, { eventId, registrationId: ids.guest! }, token), () => call(registrationRoute, "/api/v1/events/missing/registrations/missing", { eventId: "missing", registrationId: "missing" }, token)],
      [() => call(fieldsRoute, `/api/v1/events/${eventId}/registration-fields`, { eventId }, token), () => call(fieldsRoute, "/api/v1/events/missing/registration-fields", { eventId: "missing" }, token)],
      [() => call(checkInsRoute, `/api/v1/events/${eventId}/check-ins`, { eventId }, token), () => call(checkInsRoute, "/api/v1/events/missing/check-ins", { eventId: "missing" }, token)],
      // A registration of tenant B's own event, asked for under tenant A's event id.
      [() => call(registrationRoute, `/api/v1/events/${eventB}/registrations/${ids.guest}`, { eventId: eventB, registrationId: ids.guest! }, token), () => call(registrationRoute, `/api/v1/events/${eventB}/registrations/missing`, { eventId: eventB, registrationId: "missing" }, token)],
    ];
    for (const [crossTenant, missing] of pairs) {
      const [a, b] = await Promise.all([crossTenant(), missing()]);
      expect(a.status).toBe(404);
      expect(b.status).toBe(404);
      expect(await a.json()).toEqual(await b.json());
    }
  });

  it("refuses malformed requests", async () => {
    const token = credentials.everything!;
    const bad = [
      `/api/v1/events/${eventId}/registrations?include=tickets`,
      `/api/v1/events/${eventId}/registrations?include=contact,contact`,
      `/api/v1/events/${eventId}/registrations?status=CANCELLED`,
      `/api/v1/events/${eventId}/registrations?organisationId=${orgB}`,
      `/api/v1/events/${eventId}/registrations?cursor=not-a-cursor`,
    ];
    for (const url of bad) expect((await call(registrationsRoute, url, { eventId }, token)).status, url).toBe(400);
    const feedCursorOnList = await call(registrationsRoute, `/api/v1/events/${eventId}/registrations?cursor=${encodeURIComponent(Buffer.from(JSON.stringify({ v: 3, at: "2030-01-01T00:00:00.000Z", id: "" })).toString("base64url"))}`, { eventId }, token);
    expect(feedCursorOnList.status).toBe(400);
    const listCursorOnFeed = await call(checkInsRoute, `/api/v1/events/${eventId}/check-ins?cursor=${encodeCursor(new Date(), "x")}`, { eventId }, token);
    expect(listCursorOnFeed.status).toBe(400);
    expect((await call(checkInsRoute, `/api/v1/events/${eventId}/check-ins?since=yesterday`, { eventId }, token)).status).toBe(400);
    expect((await call(fieldsRoute, `/api/v1/events/${eventId}/registration-fields?limit=5`, { eventId }, token)).status).toBe(400);
  });

  it("records check-ins at write time in the database, whatever the scan time", async () => {
    const before = new Date(Date.now() - 5_000);
    const scannedHoursAgo = new Date(Date.now() - 3 * 3_600_000);
    await commitCheckInProjection({ rsvpId: ids.guest!, actorUserId: staffUserId, source: "offline-sync", checkedInAt: scannedHoursAgo, force: false });
    const row = await prisma.checkInEvent.findFirstOrThrow({ where: { rsvpId: ids.guest }, select: { occurredAt: true, recordedAt: true } });
    expect(row.occurredAt.toISOString()).toBe(scannedHoursAgo.toISOString());
    expect(row.recordedAt!.getTime()).toBeGreaterThan(before.getTime());
    expect(row.recordedAt!.getTime()).toBeLessThan(Date.now() + 5_000);
  });

  it("holds new changes back until they settle, then hands them out in recorded order", async () => {
    // Just recorded (the offline check-in above, the anonymised registration's removal): not handed out yet, and the cursor stays before them.
    const fresh = await listApiCheckInChanges(orgA, eventId, { limit: 50, from: null });
    expect(fresh?.data).toEqual([]);
    const guestRow = await prisma.checkInEvent.findFirstOrThrow({ where: { rsvpId: ids.guest }, select: { recordedAt: true } });
    expect(decodeFeedCursor(fresh!.pagination.nextCursor)!.at.getTime()).toBeLessThan(guestRow.recordedAt!.getTime());

    await commitCheckInProjection({ rsvpId: ids.child!, actorUserId: staffUserId, source: "mobile-scan", checkedInAt: new Date(), force: false });
    await commitUndoCheckInProjection({ rsvpId: ids.child!, actorUserId: staffUserId, source: "online" });
    await prisma.rSVP.delete({ where: { id: ids.removable } });
    await age(120);

    const { changes, cursor } = await readAll(null, 2);
    expect(changes.map((change) => [change.type, change.registrationId])).toEqual([
      ["REGISTRATION_REMOVED", ids.anonymised],
      ["CHECKED_IN", ids.guest],
      ["CHECKED_IN", ids.child],
      ["CHECK_IN_UNDONE", ids.child],
      ["REGISTRATION_REMOVED", ids.removable],
    ]);
    // The offline scan keeps its scan time but is positioned by when it was recorded.
    expect(Date.parse(changes[1]!.occurredAt)).toBeLessThan(Date.parse(changes[1]!.recordedAt) - 3_600_000);
    expect(changes[1]).toMatchObject({ source: "offline-sync", day: null });
    expect(changes[3]).toMatchObject({ source: "online" });
    expect(changes[4]).toMatchObject({ source: null, day: null });
    const serialized = JSON.stringify(changes);
    for (const secret of [staffUserId, `Door staff ${suffix}`, PARENT_EMAIL, ...tokens]) expect(serialized).not.toContain(secret);

    // A client that follows the cursor sees each change once, and then nothing.
    expect(new Set(changes.map((change) => change.id)).size).toBe(changes.length);
    const caughtUp = await listApiCheckInChanges(orgA, eventId, { limit: 50, from: cursor });
    expect(caughtUp?.data).toEqual([]);
    expect(caughtUp?.pagination.hasMore).toBe(false);
  });

  it("starts at a time when asked, and stays inside the organisation", async () => {
    const all = await readAll(null);
    expect(all.changes.length).toBeGreaterThanOrEqual(4);
    const since = new Date(Date.parse(all.changes[1]!.recordedAt));
    const fromSince = await call(checkInsRoute, `/api/v1/events/${eventId}/check-ins?since=${since.toISOString()}`, { eventId }, credentials.checkins!);
    expect(fromSince.status).toBe(200);
    const body = (await fromSince.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((change) => change.id)).toEqual(all.changes.slice(1).map((change) => change.id));
    await expect(listApiCheckInChanges(orgB, eventId, { limit: 50, from: null })).resolves.toBeNull();
    // Tenant B's event has no changes of tenant A's.
    await expect(listApiCheckInChanges(orgB, eventB, { limit: 50, from: null })).resolves.toMatchObject({ data: [] });
  });

  it("never skips a change whose transaction commits after a later one", async () => {
    settle.seconds = 3;
    try {
      const { cursor: startAt } = await readAll(null);
      // A: starts first and stays open; B: starts later and commits first.
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const slow = prisma.$transaction(async (tx) => {
        const committed = await commitCheckInProjectionTx(tx, { rsvpId: ids.withAccount!, actorUserId: null, source: "online", checkedInAt: new Date(), force: true });
        await held;
        return committed.result;
      }, { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await commitCheckInProjection({ rsvpId: ids.pending!, actorUserId: null, source: "online", checkedInAt: new Date(), force: true });

      // While A is open nothing has settled, so the cursor cannot pass A's position.
      const during = await listApiCheckInChanges(orgA, eventId, { limit: 50, from: startAt });
      expect(during?.data).toEqual([]);
      release();
      await expect(slow).resolves.toMatchObject({ state: "checked-in" });

      await new Promise((resolve) => setTimeout(resolve, 3_500));
      const after = await listApiCheckInChanges(orgA, eventId, { limit: 50, from: decodeFeedCursor(during!.pagination.nextCursor) });
      expect(after?.data.map((change) => change.registrationId)).toEqual([ids.withAccount, ids.pending]);
    } finally {
      settle.seconds = 60;
    }
  });

  it("reads door log rows written before recordedAt existed by their scan time, once, from any cursor", async () => {
    const { changes: recorded } = await readAll(null);
    expect(recorded.length).toBeGreaterThanOrEqual(2);
    // An old row (no recordedAt) scanned between the first two settled changes.
    const scannedAt = new Date(Date.parse(recorded[1]!.recordedAt) - 1);
    const legacy = await prisma.checkInEvent.create({
      data: { rsvpId: ids.guest!, action: "CHECKED_IN", source: "online", occurredAt: scannedAt, recordedAt: null },
      select: { id: true },
    });
    try {
      const { changes } = await readAll(null, 2);
      expect(changes.filter((change) => change.id === legacy.id)).toEqual([
        expect.objectContaining({ type: "CHECKED_IN", registrationId: ids.guest, occurredAt: scannedAt.toISOString(), recordedAt: scannedAt.toISOString() }),
      ]);
      expect(changes).toHaveLength(recorded.length + 1);
      // Ordered by position, then id in byte order, across both door log branches and removals.
      const positions = changes.map((change) => ({ at: new Date(change.recordedAt), id: change.id }));
      for (let index = 1; index < positions.length; index += 1) expect(compareFeedPositions(positions[index - 1]!, positions[index]!)).toBeLessThan(0);
      // Resuming from any change's position hands out exactly the changes after it.
      for (let index = 0; index < positions.length; index += 1) {
        const resumed = await readAll(positions[index]!, 2);
        expect(resumed.changes.map((change) => change.id)).toEqual(changes.slice(index + 1).map((change) => change.id));
      }
    } finally {
      await prisma.checkInEvent.delete({ where: { id: legacy.id } });
    }
  });

  it("serves the feed over the route with an always-set cursor and the roster still works", async () => {
    const response = await call(checkInsRoute, `/api/v1/events/${eventId}/check-ins?limit=1`, { eventId }, credentials.checkins!);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { data: unknown[]; pagination: { nextCursor: string; hasMore: boolean } };
    expect(body.data).toHaveLength(1);
    expect(body.pagination).toMatchObject({ hasMore: true, nextCursor: expect.any(String) });

    const roster = await call(participantsRoute, `/api/v1/events/${eventId}/participants?include=attendance`, { eventId }, credentials.participants!);
    expect(roster.status).toBe(200);
    expect(await roster.text()).not.toContain(PARENT_EMAIL);
  });
});
