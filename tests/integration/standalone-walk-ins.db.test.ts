import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventEntryMode, EventPermission, EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";
process.env.AUTH_SECRET ||= "integration-auth-secret-with-at-least-32-characters";

const identity = vi.hoisted(() => ({ id: "" }));
const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
}));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }),
  headers: async () => new Headers({ "x-real-ip": `198.51.100.${Math.floor(Math.random() * 250)}` }),
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  registrationRateLimit: async () => ({ ok: true }),
}));

import { prisma } from "@/lib/db";
import { undoCheckInForUser } from "@/lib/core/checkin";
import { addStandaloneWalkIn, registerAtDoor, resolveDoorPage } from "@/lib/core/standaloneWalkIns";
import { addWalkInForUser, loadWalkInFormForUser } from "@/lib/core/standaloneWalkInsDesk";
import { createDoorLinkForUser, setDoorWindowForUser, setEntryModeForUser, setStationWalkInsForUser, turnOffDoorLinkForUser } from "@/lib/core/walkInSettings";
import { hashDoorKey } from "@/lib/doorRegistrationKey";
import { submitRsvpCore, submitManualGuestRsvpCore, WALK_IN_ONLY_REGISTRATION } from "@/lib/rsvpCore";
import { addEventToGroup, deleteEventGroup, removeEventFromGroup } from "@/lib/core/eventGroups";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";
import { POST as doorPost } from "@/app/api/door-registration/route";
import { POST as mobileLogin } from "@/app/api/mobile/v1/auth/login/route";
import { GET as mobileWalkInForm, POST as mobileAddWalkIn } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/walk-ins/route";

/*
 * On-the-spot registration for individual events outside an event group
 * (docs/FEATURES.md, "On-the-spot registration"): Add walk-in at the desk,
 * station and app under the Event row lock, the door registration link, the
 * settings and their permissions, tenant isolation, and online registration
 * against walk-in only and held places.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const PASSWORD = "correct horse battery staple";
let organisationId = "";
let otherOrganisationId = "";
let orgSlug = "";
let otherOrgSlug = "";
const users = { owner: "", member: "", checker: "", manager: "", editor: "", outsider: "", account: "" };
let sequence = 0;

async function makeEvent(label: string, options: { capacity?: number | null; entryMode?: EventEntryMode; walkInPlaces?: number | null; organisationId?: string; stationAdmit?: boolean; stationOverride?: boolean; pin?: boolean; startInMinutes?: number; registrationClosed?: boolean; status?: EventStatus; doorQuestions?: boolean } = {}) {
  sequence += 1;
  const start = new Date(Date.now() + (options.startInMinutes ?? 30) * 60_000);
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? organisationId,
      title: `Spot ${label}`,
      slug: `spot-${label}-${sequence}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 4 * 60 * 60_000),
      timezone: "UTC",
      status: options.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: options.capacity === undefined ? 10 : options.capacity,
      entryMode: options.entryMode ?? EventEntryMode.WALK_IN,
      walkInPlaces: options.walkInPlaces ?? null,
      stationCanAdmitWalkIns: options.stationAdmit ?? false,
      stationCanOverrideCapacity: options.stationOverride ?? false,
      checkInStationPinHash: options.pin ? "$2a$12$placeholderplaceholderplaceholderplaceholderpla" : null,
      registrationClosesAt: options.registrationClosed ? new Date(Date.now() - 60_000) : null,
      page: { create: { isPublished: true } },
      ...(options.doorQuestions
        ? {
            registrationForm: {
              create: {
                fields: {
                  create: [
                    { key: "shirt", label: "T-shirt size", type: RegistrationFieldType.RADIO, required: true, options: ["S", "M", "L"], sortOrder: 1, settings: { askAtDoor: true } },
                    { key: "company", label: "Company", type: RegistrationFieldType.TEXT, required: true, sortOrder: 2 },
                  ],
                },
              },
            },
          }
        : {}),
    },
  });
  return event;
}

async function fill(eventId: string, count: number) {
  for (let index = 0; index < count; index += 1) {
    sequence += 1;
    await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:fill-${sequence}-${suffix}@example.test`, guestEmail: `fill-${sequence}-${suffix}@example.test`, guestName: `Filler ${index}`, status: RsvpStatus.CONFIRMED } });
  }
}

const person = (name: string, extra: Record<string, unknown> = {}) => ({ name, ...extra });
const deskInput = (eventId: string, who: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ organisationSlug: orgSlug, eventId, person: who, ...extra });
const confirmed = (eventId: string) => prisma.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED, isCrew: false } });

function jsonRequest(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://yuyu.test${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "https://yuyu.test", "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body) });
}

async function stationCall(event: { id: string; slug: string; checkInStationSecretVersion: number }, body: Record<string, unknown>) {
  stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion, Date.now());
  const response = await stationPost(jsonRequest("/api/check-in/station", { organisationSlug: orgSlug, eventSlug: event.slug, ...body }));
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  orgSlug = `spot-${suffix}`;
  otherOrgSlug = `spot-other-${suffix}`;
  for (const key of Object.keys(users) as Array<keyof typeof users>) {
    users[key] = (await prisma.user.create({ data: { email: `spot-${key}-${suffix}@example.test`, name: `Spot ${key}`, emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) } })).id;
  }
  const org = await prisma.organisation.create({
    data: { name: `Spot ${suffix}`, slug: orgSlug, memberships: { create: [{ userId: users.owner, role: MembershipRole.OWNER }, { userId: users.member, role: MembershipRole.MEMBER }, { userId: users.checker, role: MembershipRole.MEMBER }, { userId: users.manager, role: MembershipRole.MEMBER }, { userId: users.editor, role: MembershipRole.MEMBER }] } },
  });
  organisationId = org.id;
  const other = await prisma.organisation.create({ data: { name: `Spot other ${suffix}`, slug: otherOrgSlug, memberships: { create: [{ userId: users.outsider, role: MembershipRole.OWNER }] } } });
  otherOrganisationId = other.id;
  identity.id = users.owner;
});

afterAll(async () => {
  for (const id of [organisationId, otherOrganisationId]) {
    if (!id) continue;
    await prisma.outboxMessage.deleteMany({ where: { organisationId: id } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: id } });
    await prisma.organisation.deleteMany({ where: { id } });
  }
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
  await prisma.$disconnect();
});

async function grant(userId: string, eventId: string, permissions: EventPermission[]) {
  await prisma.eventCollaborator.create({ data: { userId, eventId, permissions } });
}

describe.sequential("on-the-spot registration", () => {
  it("lets owners turn on walk-ins for an individual event outside a group, never for team events or plain members", async () => {
    const event = await makeEvent("settings", { entryMode: EventEntryMode.REGISTRATION_ONLY, capacity: 20 });
    const input = { organisationSlug: orgSlug, eventId: event.id };
    expect(await setEntryModeForUser(users.member, { ...input, entryMode: "WALK_IN" })).toMatchObject({ ok: false });
    expect(await setEntryModeForUser(users.owner, { ...input, entryMode: "BOTH", walkInPlaces: 5 })).toMatchObject({ ok: true, data: { entryMode: "BOTH", walkInPlaces: 5 } });
    expect(await setStationWalkInsForUser(users.owner, { ...input, stationCanAdmitWalkIns: true, stationCanOverrideCapacity: false })).toMatchObject({ ok: true, data: { stationCanAdmitWalkIns: true } });
    // Another organisation's owner can't touch it.
    expect(await setEntryModeForUser(users.outsider, { ...input, entryMode: "REGISTRATION_ONLY" })).toMatchObject({ ok: false });

    const team = await makeEvent("settings-team", { entryMode: EventEntryMode.REGISTRATION_ONLY });
    await prisma.event.update({ where: { id: team.id }, data: { registrationMode: "TEAM", teamMaxSize: 4 } });
    expect(await setEntryModeForUser(users.owner, { organisationSlug: orgSlug, eventId: team.id, entryMode: "WALK_IN" })).toMatchObject({ ok: false, error: expect.stringContaining("team registration") });
    expect(await setStationWalkInsForUser(users.owner, { organisationSlug: orgSlug, eventId: team.id, stationCanAdmitWalkIns: true, stationCanOverrideCapacity: false })).toMatchObject({ ok: false });
  });

  it("adds a walk-in at the desk: confirmed, checked in, door answers only, ticket emailed", async () => {
    const event = await makeEvent("desk", { doorQuestions: true });
    await grant(users.checker, event.id, [EventPermission.CHECK_IN]);
    const missing = await addWalkInForUser(users.checker, deskInput(event.id, person("Ana Door", { email: "Ana.Door@Example.test" })));
    expect(missing).toMatchObject({ ok: false });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);

    const added = await addWalkInForUser(users.checker, deskInput(event.id, person("Ana Door", { email: "Ana.Door@Example.test", answers: { shirt: "M", company: "ignored" } })));
    expect(added).toMatchObject({ ok: true, data: { placesTaken: 1, capacity: 10, overridden: false, emailed: true, result: { displayName: "Ana Door", email: "ana.door@example.test", status: "CONFIRMED", alreadyCheckedIn: false } } });
    const rsvp = await prisma.rSVP.findUniqueOrThrow({ where: { id: added.ok ? added.data!.result.rsvpId : "" }, include: { answers: { include: { field: true } } } });
    expect(rsvp).toMatchObject({ isWalkIn: true, registeredAtDoor: false, status: "CONFIRMED", attendeeKey: "guest:ana.door@example.test", guestSelfSignUp: false });
    expect(rsvp.checkedInAt).not.toBeNull();
    // Only the Ask at the door question was stored.
    expect(rsvp.answers.map((answer) => [answer.field.key, answer.valueText])).toEqual([["shirt", "M"]]);
    const mail = await prisma.outboxMessage.findMany({ where: { kind: "rsvp-confirmation", payload: { path: ["checkInToken"], equals: rsvp.checkInToken } } });
    expect(mail).toHaveLength(1);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: rsvp.id, action: "CHECKED_IN" } })).toBe(1);

    // No email: a random attendee key, no mail.
    const anonymous = await addWalkInForUser(users.checker, deskInput(event.id, person("Bo Door", { answers: { shirt: "S" } })));
    expect(anonymous).toMatchObject({ ok: true, data: { emailed: false, result: { email: null } } });
    const row = await prisma.rSVP.findUniqueOrThrow({ where: { id: anonymous.ok ? anonymous.data!.result.rsvpId : "" } });
    expect(row.attendeeKey).toMatch(/^walkin:[A-Za-z0-9_-]{22}$/);

    // The same email again: refused, and the desk is told to check them in instead.
    expect(await addWalkInForUser(users.checker, deskInput(event.id, person("Ana Again", { email: "ana.door@example.test", answers: { shirt: "L" } })))).toMatchObject({ ok: false, code: "ALREADY_REGISTERED" });
    expect(await confirmed(event.id)).toBe(2);
  });

  it("refuses the wrong role, another organisation, a grouped-only setting and a closed event", async () => {
    const event = await makeEvent("roles");
    await grant(users.editor, event.id, [EventPermission.EDIT_DETAILS]);
    expect(await addWalkInForUser(users.editor, deskInput(event.id, person("Eve")))).toMatchObject({ ok: false, error: "You do not have permission to operate check-in." });
    expect(await addWalkInForUser(users.outsider, { organisationSlug: otherOrgSlug, eventId: event.id, person: person("Eve") })).toMatchObject({ ok: false });
    expect(await addWalkInForUser(users.outsider, deskInput(event.id, person("Eve")))).toMatchObject({ ok: false });
    expect(await addWalkInForUser(null, deskInput(event.id, person("Eve")))).toMatchObject({ ok: false, error: "You must be signed in." });
    const off = await makeEvent("roles-off", { entryMode: EventEntryMode.REGISTRATION_ONLY });
    expect(await addWalkInForUser(users.owner, deskInput(off.id, person("Eve")))).toMatchObject({ ok: false, error: "This event doesn't take walk-ins at the door." });
    const draft = await makeEvent("roles-draft", { status: EventStatus.DRAFT });
    expect(await addWalkInForUser(users.owner, deskInput(draft.id, person("Eve")))).toMatchObject({ ok: false, error: expect.stringContaining("isn't open") });
    expect(await prisma.rSVP.count({ where: { eventId: { in: [event.id, off.id, draft.id] } } })).toBe(0);
  });

  it("adds past capacity only for registration managers, with an audit record", async () => {
    const event = await makeEvent("full", { capacity: 2 });
    await fill(event.id, 2);
    await grant(users.checker, event.id, [EventPermission.CHECK_IN]);
    await grant(users.manager, event.id, [EventPermission.CHECK_IN, EventPermission.MANAGE_REGISTRATIONS]);
    expect(await addWalkInForUser(users.checker, deskInput(event.id, person("Cy Full")))).toMatchObject({ ok: false, code: "CAPACITY_FULL", error: "Full: 2 of 2 places taken." });
    expect(await addWalkInForUser(users.checker, deskInput(event.id, person("Cy Full"), { overrideCapacity: true }))).toMatchObject({ ok: false, code: "CAPACITY_FULL" });
    const form = await loadWalkInFormForUser(users.checker, { organisationSlug: orgSlug, eventId: event.id });
    expect(form).toMatchObject({ ok: true, data: { full: true, canOverride: false, placesTaken: 2 } });
    expect(await loadWalkInFormForUser(users.manager, { organisationSlug: orgSlug, eventId: event.id })).toMatchObject({ ok: true, data: { canOverride: true } });
    const over = await addWalkInForUser(users.manager, deskInput(event.id, person("Cy Full"), { overrideCapacity: true }));
    expect(over).toMatchObject({ ok: true, data: { overridden: true, placesTaken: 3 } });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "EVENT_WALK_IN_CAPACITY_OVERRIDE", targetId: over.ok ? over.data!.result.rsvpId : "" } });
    expect(audit).toMatchObject({ actorUserId: users.manager, organisationId });
    expect(JSON.stringify(audit.metadata)).not.toMatch(/checkInToken|@/);
  });

  it("never admits more people than there are places when desks add at once", async () => {
    const event = await makeEvent("race", { capacity: 3 });
    await fill(event.id, 1);
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => addStandaloneWalkIn(event.id, { kind: "desk", userId: users.owner }, { name: `Racer ${index}`, answers: {} }, { overrideCapacity: false, day: null, source: "online" })));
    expect(results.filter((result) => result.state === "added")).toHaveLength(2);
    expect(results.filter((result) => result.state === "full")).toHaveLength(4);
    expect(await confirmed(event.id)).toBe(3);
  });

  it("lets the PIN station add walk-ins only when allowed, and past capacity only with its override switch", async () => {
    const closed = await makeEvent("station-closed", { pin: true });
    const refused = await stationCall(closed, { action: "addWalkIn", person: person("Di Station") });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("This event doesn't take walk-ins at the door.");

    const open = await makeEvent("station-open", { pin: true, stationAdmit: true, capacity: 1 });
    const added = await stationCall(open, { action: "addWalkIn", person: person("Di Station", { email: "di@example.test" }) });
    expect(added.status).toBe(200);
    expect(added.body.data).toMatchObject({ displayName: "Di Station", email: "di@example.test", walkIn: "added", placesTaken: 1 });
    // The station created this person, so it gets their check-in code for the badge, never their ticket token.
    const row = await prisma.rSVP.findFirstOrThrow({ where: { eventId: open.id } });
    expect(added.body.data.checkInQrToken).toBe(row.scanCode);
    expect(JSON.stringify(added.body)).not.toContain(row.checkInToken);
    const full = await stationCall(open, { action: "addWalkIn", person: person("Ed Station"), overrideCapacity: true });
    expect(full).toMatchObject({ status: 409, body: { code: "CAPACITY_FULL" } });
    // Never the existing registration's id or ticket for a repeated email.
    const repeat = await stationCall(open, { action: "addWalkIn", person: person("Di Again", { email: "di@example.test" }), overrideCapacity: true });
    expect(repeat.status).toBe(409);
    expect(JSON.stringify(repeat.body)).not.toContain(row.id);
    expect(JSON.stringify(repeat.body)).not.toContain(row.checkInToken);

    await prisma.event.update({ where: { id: open.id }, data: { stationCanOverrideCapacity: true } });
    const over = await stationCall(open, { action: "addWalkIn", person: person("Ed Station"), overrideCapacity: true });
    expect(over.status).toBe(200);
    expect(await prisma.auditEvent.count({ where: { action: "EVENT_WALK_IN_CAPACITY_OVERRIDE", targetId: over.body.data.rsvpId, actorUserId: null } })).toBe(1);
  });

  it("removes a desk walk-in when its check-in is undone, but keeps a door registration", async () => {
    const event = await makeEvent("undo");
    const added = await addWalkInForUser(users.owner, deskInput(event.id, person("Fay Undo")));
    const deskId = added.ok ? added.data!.result.rsvpId : "";
    expect(await undoCheckInForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id, rsvpId: deskId })).toEqual({ ok: true, data: { walkInRemoved: true } });
    expect(await prisma.rSVP.findUnique({ where: { id: deskId } })).toBeNull();

    const door = await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `walkin:door-${suffix}`, guestName: "Gus Door", status: RsvpStatus.CONFIRMED, isWalkIn: true, registeredAtDoor: true, checkedInAt: new Date() } });
    await prisma.checkInEvent.create({ data: { rsvpId: door.id, action: "CHECKED_IN", source: "online" } });
    expect(await undoCheckInForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id, rsvpId: door.id })).toEqual({ ok: true, data: { walkInRemoved: false } });
    expect(await prisma.rSVP.findUnique({ where: { id: door.id }, select: { checkedInAt: true, status: true } })).toEqual({ checkedInAt: null, status: "CONFIRMED" });
  });

  it("enforces the walk-in CHECKs in the database", async () => {
    const event = await makeEvent("checks");
    await expect(prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `walkin:crew-${suffix}`, isWalkIn: true, isCrew: true, status: RsvpStatus.CONFIRMED } })).rejects.toThrow();
    await expect(prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:door-${suffix}@example.test`, registeredAtDoor: true, status: RsvpStatus.CONFIRMED } })).rejects.toThrow();
  });

  it("refuses online registration at a walk-in only event and keeps held places for the door", async () => {
    const walkInOnly = await makeEvent("online-walkin");
    const online = await submitRsvpCore({ orgSlug, eventSlug: walkInOnly.slug, guestEmail: `hal-${suffix}@example.test`, name: "Hal Online", answers: {} }, { userId: null });
    expect(online).toMatchObject({ ok: false, error: WALK_IN_ONLY_REGISTRATION });
    // An organiser may still add someone by hand.
    expect(await submitManualGuestRsvpCore({ organisationSlug: orgSlug, eventId: walkInOnly.id, guestEmail: `ivy-${suffix}@example.test`, name: "Ivy Manual", answers: {} }, { organisationId })).toMatchObject({ ok: true, data: { status: "CONFIRMED" } });

    const both = await makeEvent("online-both", { entryMode: EventEntryMode.BOTH, capacity: 4, walkInPlaces: 2 });
    for (const name of ["jo", "kim"]) {
      expect(await submitRsvpCore({ orgSlug, eventSlug: both.slug, guestEmail: `${name}-${suffix}@example.test`, name, answers: {} }, { userId: null })).toMatchObject({ ok: true, data: { status: "CONFIRMED" } });
    }
    // The online share (4 - 2) is used: the next online registration waits...
    expect(await submitRsvpCore({ orgSlug, eventSlug: both.slug, guestEmail: `lee-${suffix}@example.test`, name: "lee", answers: {} }, { userId: null })).toMatchObject({ ok: true, data: { status: "WAITLISTED" } });
    // ...while the held places still take walk-ins.
    expect(await addWalkInForUser(users.owner, deskInput(both.id, person("Mo Walk")))).toMatchObject({ ok: true, data: { placesTaken: 3 } });
  });

  it("creates, replaces and turns off the door link, storing only a digest and auditing no key", async () => {
    const event = await makeEvent("door-link");
    const target = { organisationSlug: orgSlug, eventId: event.id };
    expect(await createDoorLinkForUser(users.member, target)).toMatchObject({ ok: false });
    const off = await makeEvent("door-link-off", { entryMode: EventEntryMode.REGISTRATION_ONLY });
    expect(await createDoorLinkForUser(users.owner, { organisationSlug: orgSlug, eventId: off.id })).toMatchObject({ ok: false, error: expect.stringContaining("Turn on walk-ins") });

    const first = await createDoorLinkForUser(users.owner, target);
    expect(first).toMatchObject({ ok: true, data: { replaced: false, state: { on: true, opensMinutesBefore: 60 } } });
    const key = new URL(first.ok ? first.data!.path : "", "https://yuyu.test").searchParams.get("k")!;
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = await prisma.eventDoorRegistration.findUniqueOrThrow({ where: { eventId: event.id } });
    expect(row.keyHash).toBe(hashDoorKey(key));
    expect(row.keyHash).not.toContain(key);
    const audits = await prisma.auditEvent.findMany({ where: { targetId: event.id, action: { startsWith: "EVENT_DOOR_REGISTRATION" } } });
    expect(JSON.stringify(audits)).not.toContain(key);

    expect(await setDoorWindowForUser(users.owner, { ...target, opensMinutesBefore: 1441 })).toMatchObject({ ok: false });
    expect(await setDoorWindowForUser(users.owner, { ...target, opensMinutesBefore: 120 })).toMatchObject({ ok: true, data: { opensMinutesBefore: 120 } });
    const second = await createDoorLinkForUser(users.owner, target);
    expect(second).toMatchObject({ ok: true, data: { replaced: true, state: { opensMinutesBefore: 120 } } });
    expect(await resolveDoorPage(orgSlug, event.slug, key)).toEqual({ state: "unknown" });

    const newKey = new URL(second.ok ? second.data!.path : "", "https://yuyu.test").searchParams.get("k")!;
    expect((await resolveDoorPage(orgSlug, event.slug, newKey)).state).toBe("open");
    // Turning walk-ins off turns the link off too.
    expect(await setEntryModeForUser(users.owner, { ...target, entryMode: "REGISTRATION_ONLY" })).toMatchObject({ ok: true });
    expect(await prisma.eventDoorRegistration.count({ where: { eventId: event.id } })).toBe(0);
    expect(await turnOffDoorLinkForUser(users.owner, target)).toMatchObject({ ok: true, data: { on: false } });
  });

  it("registers guests at the door within the window and places, refusing everything else with one answer", async () => {
    const event = await makeEvent("door", { capacity: 3, registrationClosed: true, startInMinutes: 90, doorQuestions: true });
    const created = await createDoorLinkForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id });
    const key = new URL(created.ok ? created.data!.path : "", "https://yuyu.test").searchParams.get("k")!;
    const base = { orgSlug, eventSlug: event.slug, key, name: "Nia Phone", email: "", answers: { shirt: "L" } };

    // Opens 60 minutes before the start: not yet, 90 minutes before.
    const early = await registerAtDoor(base);
    expect(early.state).toBe("not-yet");
    const now = new Date(event.startDateTime.getTime() - 30 * 60_000);
    expect(await registerAtDoor({ ...base, answers: {} }, now)).toMatchObject({ state: "invalid" });
    const done = await registerAtDoor(base, now);
    expect(done).toMatchObject({ state: "registered" });
    const row = await prisma.rSVP.findUniqueOrThrow({ where: { id: done.state === "registered" ? done.rsvpId : "" } });
    // Online registration had closed; the door still registers, confirmed but not checked in.
    expect(row).toMatchObject({ status: "CONFIRMED", isWalkIn: true, registeredAtDoor: true, checkedInAt: null, guestSelfSignUp: true });
    expect(done.state === "registered" ? done.ticketToken : "").toBe(row.checkInToken);

    // With an email, the answer is always the same and never carries a ticket: the ticket goes only to the address.
    const ticketsMailedTo = async (to: string) =>
      (await prisma.outboxMessage.findMany({ where: { kind: "rsvp-confirmation" }, select: { payload: true } }))
        .map((message) => message.payload as { to?: string; checkInToken?: string })
        .filter((payload) => payload.to === to)
        .map((payload) => payload.checkInToken);
    // Already registered here: nothing new, and the address is sent its own existing ticket.
    const taken = await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:taken-${suffix}@example.test`, guestEmail: `taken-${suffix}@example.test`, guestName: "Taken", status: RsvpStatus.WAITLISTED } });
    expect(await registerAtDoor({ ...base, email: `taken-${suffix}@example.test` }, now)).toEqual({ state: "emailed" });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, guestEmail: `taken-${suffix}@example.test` } })).toBe(1);
    expect(await ticketsMailedTo(`taken-${suffix}@example.test`)).toEqual([taken.checkInToken]);
    // A declined registration gets nothing, with the same answer.
    await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:declined-${suffix}@example.test`, guestEmail: `declined-${suffix}@example.test`, guestName: "Declined", status: RsvpStatus.REJECTED } });
    expect(await registerAtDoor({ ...base, email: `declined-${suffix}@example.test` }, now)).toEqual({ state: "emailed" });
    expect(await ticketsMailedTo(`declined-${suffix}@example.test`)).toEqual([]);
    // An account's address is registered like any other address (as at the desk), and the ticket is emailed to it.
    expect(await registerAtDoor({ ...base, name: "Acc Phone", email: `spot-account-${suffix}@example.test` }, now)).toEqual({ state: "emailed" });
    const accountRow = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, guestEmail: `spot-account-${suffix}@example.test` } });
    expect(accountRow).toMatchObject({ userId: null, registeredAtDoor: true, status: "CONFIRMED" });
    expect(await ticketsMailedTo(`spot-account-${suffix}@example.test`)).toEqual([accountRow.checkInToken]);
    // A new address.
    expect(await registerAtDoor({ ...base, name: "Oz Phone", email: `oz-${suffix}@example.test` }, now)).toEqual({ state: "emailed" });
    const ozRow = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, guestEmail: `oz-${suffix}@example.test` } });
    expect(await ticketsMailedTo(`oz-${suffix}@example.test`)).toEqual([ozRow.checkInToken]);

    // Places are checked before the address, so a full event answers the same for every address.
    expect(await registerAtDoor({ ...base, name: "Pip Phone" }, now)).toEqual({ state: "full" });
    expect(await registerAtDoor({ ...base, email: `taken-${suffix}@example.test` }, now)).toEqual({ state: "full" });
    expect(await registerAtDoor({ ...base, email: `pip-${suffix}@example.test` }, now)).toEqual({ state: "full" });
    expect(await registerAtDoor(base, new Date(event.endDateTime.getTime() + 1))).toEqual({ state: "ended" });

    // Wrong key, another event's slug, another organisation's slug, a malformed key: the same answer.
    expect(await registerAtDoor({ ...base, key: "A".repeat(43) }, now)).toEqual({ state: "unknown" });
    expect(await registerAtDoor({ ...base, key: "short" }, now)).toEqual({ state: "unknown" });
    const sibling = await makeEvent("door-sibling");
    expect(await registerAtDoor({ ...base, eventSlug: sibling.slug }, now)).toEqual({ state: "unknown" });
    expect(await registerAtDoor({ ...base, orgSlug: otherOrgSlug }, now)).toEqual({ state: "unknown" });
    await prisma.event.update({ where: { id: event.id }, data: { status: EventStatus.DRAFT } });
    expect(await registerAtDoor({ ...base, name: "Quin" }, now)).toEqual({ state: "unknown" });
    await prisma.event.update({ where: { id: event.id }, data: { status: EventStatus.PUBLISHED } });
    await turnOffDoorLinkForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id });
    expect(await registerAtDoor({ ...base, name: "Quin" }, now)).toEqual({ state: "unknown" });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, registeredAtDoor: true } })).toBe(3);
  });

  it("never registers more people at the door than there are places when phones submit at once", async () => {
    const event = await makeEvent("door-race", { capacity: 3, startInMinutes: 10 });
    await fill(event.id, 1);
    const created = await createDoorLinkForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id });
    const key = new URL(created.ok ? created.data!.path : "", "https://yuyu.test").searchParams.get("k")!;
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) => registerAtDoor({ orgSlug, eventSlug: event.slug, key, name: `Door racer ${index}`, email: index % 2 === 0 ? "" : `door-racer-${index}-${suffix}@example.test`, answers: {} })),
    );
    expect(results.filter((result) => result.state === "registered" || result.state === "emailed")).toHaveLength(2);
    expect(results.filter((result) => result.state === "full")).toHaveLength(4);
    expect(await confirmed(event.id)).toBe(3);
  });

  it("deletes the door link when an event joins or leaves a group, or its group is deleted", async () => {
    const makeGroup = async (label: string) =>
      prisma.eventGroup.create({ data: { organisationId, title: `Spot group ${label}`, slug: `spot-group-${label}-${suffix}`, startDateTime: new Date(Date.now() + 60 * 60_000), endDateTime: new Date(Date.now() + 10 * 60 * 60_000), timezone: "UTC", isPublished: false } });
    const ctx = { organisationId, actorUserId: users.owner };
    const event = await makeEvent("door-group", { stationAdmit: true, stationOverride: true, walkInPlaces: null });
    const target = { organisationSlug: orgSlug, eventId: event.id };
    const first = await createDoorLinkForUser(users.owner, target);
    const firstKey = new URL(first.ok ? first.data!.path : "", "https://yuyu.test").searchParams.get("k")!;

    // Joining a group drops the link and the outside-a-group walk-in settings.
    const group = await makeGroup("join");
    expect(await addEventToGroup(ctx, group.id, event.id, "ACTIVITY")).toMatchObject({ ok: true });
    expect(await prisma.eventDoorRegistration.count({ where: { eventId: event.id } })).toBe(0);
    expect(await prisma.event.findUniqueOrThrow({ where: { id: event.id }, select: { entryMode: true, stationCanAdmitWalkIns: true, stationCanOverrideCapacity: true } })).toEqual({ entryMode: "REGISTRATION_ONLY", stationCanAdmitWalkIns: false, stationCanOverrideCapacity: false });

    // Leaving it and turning walk-ins on again: the old QR stays dead.
    expect(await removeEventFromGroup(ctx, group.id, event.id)).toMatchObject({ ok: true });
    expect(await setEntryModeForUser(users.owner, { ...target, entryMode: "WALK_IN" })).toMatchObject({ ok: true });
    expect(await registerAtDoor({ orgSlug, eventSlug: event.slug, key: firstKey, name: "Old QR", email: "", answers: {} })).toEqual({ state: "unknown" });

    // Even a link row left behind while the event sits in a group (written directly here) goes when it leaves or the group is deleted.
    await prisma.eventDoorRegistration.create({ data: { eventId: event.id, keyHash: hashDoorKey("C".repeat(43)) } });
    expect(await addEventToGroup(ctx, group.id, event.id, "ACTIVITY")).toMatchObject({ ok: true });
    await prisma.eventDoorRegistration.create({ data: { eventId: event.id, keyHash: hashDoorKey("D".repeat(43)) } });
    expect(await removeEventFromGroup(ctx, group.id, event.id)).toMatchObject({ ok: true });
    expect(await prisma.eventDoorRegistration.count({ where: { eventId: event.id } })).toBe(0);
    expect(await addEventToGroup(ctx, group.id, event.id, "ACTIVITY")).toMatchObject({ ok: true });
    await prisma.eventDoorRegistration.create({ data: { eventId: event.id, keyHash: hashDoorKey("E".repeat(43)) } });
    expect(await deleteEventGroup(ctx, group.id)).toMatchObject({ ok: true });
    expect(await prisma.eventDoorRegistration.count({ where: { eventId: event.id } })).toBe(0);
  });

  it("answers the public door route with generic errors and only the new ticket", async () => {
    const event = await makeEvent("door-route", { startInMinutes: 10 });
    const created = await createDoorLinkForUser(users.owner, { organisationSlug: orgSlug, eventId: event.id });
    const key = new URL(created.ok ? created.data!.path : "", "https://yuyu.test").searchParams.get("k")!;
    const body = { orgSlug, eventSlug: event.slug, key, name: "Ray Route", answers: {} };
    expect((await doorPost(jsonRequest("/api/door-registration", body, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }))).status).toBe(403);
    const unknown = await doorPost(jsonRequest("/api/door-registration", { ...body, key: "B".repeat(43) }));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ ok: false, error: "This door registration link isn't working. Ask at the desk." });
    const extra = await doorPost(jsonRequest("/api/door-registration", { ...body, status: "CONFIRMED" }));
    expect(extra.status).toBe(400);
    const ok = await doorPost(jsonRequest("/api/door-registration", body));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const answer = await ok.json();
    expect(Object.keys(answer.data).sort()).toEqual(["emailed", "ticketToken"]);
    const row = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id } });
    expect(answer.data.ticketToken).toBe(row.checkInToken);
    // With an email: never a ticket in the answer, the same for a new and an already registered address.
    for (const email of [`route-new-${suffix}@example.test`, `route-new-${suffix}@example.test`]) {
      const emailed = await doorPost(jsonRequest("/api/door-registration", { ...body, email }));
      expect(emailed.status).toBe(200);
      expect(await emailed.json()).toEqual({ ok: true, data: { ticketToken: null, emailed: true } });
    }
    // The link's hourly and daily counts hold only the two registrations made:
    // the refused requests and the repeated address cost it nothing.
    const { recordRateLimitHit } = await import("@/lib/rateLimit");
    const link = `door:${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32)}`;
    expect((await recordRateLimitHit("doorRegistrationKeyHourly", link))?.count).toBe(3);
    expect((await recordRateLimitHit("doorRegistrationKeyDaily", link))?.count).toBe(3);
  });

  it("serves Add walk-in to the app for CHECK_IN holders only, without the ticket token", async () => {
    const event = await makeEvent("mobile", { doorQuestions: true });
    await grant(users.checker, event.id, [EventPermission.CHECK_IN]);
    const login = await mobileLogin(new Request("https://yuyu.test/api/mobile/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `spot-checker-${suffix}@example.test`, password: PASSWORD, deviceName: "Door phone", platform: "android" }) }), { params: Promise.resolve({}) });
    expect(login.status).toBe(200);
    const token = (await login.json()).data.accessToken as string;
    const auth = { authorization: `Bearer ${token}` };
    const params = (eventId: string, org = orgSlug) => ({ params: Promise.resolve({ orgSlug: org, eventId }) });

    const form = await mobileWalkInForm(new Request("https://yuyu.test/x", { headers: auth }), params(event.id));
    expect(form.status).toBe(200);
    const formBody = (await form.json()).data;
    expect(formBody).toMatchObject({ available: true, full: false, canOverride: false, placesTaken: 0, capacity: 10 });
    expect(formBody.questions.map((question: { key: string }) => question.key)).toEqual(["shirt"]);

    const added = await mobileAddWalkIn(new Request("https://yuyu.test/x", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ name: "Sol App", answers: { shirt: "S" } }) }), params(event.id));
    expect(added.status).toBe(201);
    const addedBody = (await added.json()).data;
    expect(addedBody).toMatchObject({ placesTaken: 1, emailed: false, result: { displayName: "Sol App", status: "CONFIRMED" } });
    const row = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id } });
    expect(JSON.stringify(addedBody)).not.toContain(row.checkInToken);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: row.id, source: "mobile-manual" } })).toBe(1);

    const off = await makeEvent("mobile-off", { entryMode: EventEntryMode.REGISTRATION_ONLY });
    await grant(users.checker, off.id, [EventPermission.CHECK_IN]);
    expect((await (await mobileWalkInForm(new Request("https://yuyu.test/x", { headers: auth }), params(off.id))).json()).data).toMatchObject({ available: false, questions: [] });
    const refused = await mobileAddWalkIn(new Request("https://yuyu.test/x", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ name: "Sol App" }) }), params(off.id));
    expect(refused.status).toBe(409);
    // Another organisation's event is not found; an event of their own organisation without the grant is forbidden.
    const foreign = await makeEvent("mobile-foreign", { organisationId: otherOrganisationId });
    expect((await mobileWalkInForm(new Request("https://yuyu.test/x", { headers: auth }), params(foreign.id, otherOrgSlug))).status).toBe(404);
    const ungranted = await makeEvent("mobile-ungranted");
    expect((await mobileAddWalkIn(new Request("https://yuyu.test/x", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ name: "Sol" }) }), params(ungranted.id))).status).toBe(403);
    expect(await prisma.rSVP.count({ where: { eventId: { in: [off.id, foreign.id, ungranted.id] } } })).toBe(0);
  });
});
