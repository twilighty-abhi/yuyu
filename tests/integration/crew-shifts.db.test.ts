import { randomUUID } from "node:crypto";
import { CrewShiftAssignmentStatus, EventPermission, EventPrivacyType, EventStatus, MembershipRole, OutboxStatus, RegistrationMode, SoloPolicy, type Event } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Volunteer shifts (docs/VOLUNTEER_SHIFTS.md) against PostgreSQL: who may
 * manage shifts and check crew in, tenant and event scoping (including the
 * composite foreign keys), the crew ticket's sign-up with its capacity and
 * clash rules under concurrency, the shift emails and their delivery, and
 * how shifts follow crew removal, anonymising and the mobile API.
 */

// Unsubscribe links need an email key and an absolute public address.
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 21).toString("base64");
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";
const publicBase = process.env.NEXT_PUBLIC_BASE_URL.replace(/\/+$/, "");

const session = vi.hoisted(() => ({ userId: null as string | null }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => (session.userId ? { user: { id: session.userId } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("@/lib/email/transporter", () => ({ getEmailTransport: vi.fn().mockResolvedValue({ transporter: { sendMail: mail.sendMail }, from: "Yuyu <noreply@example.test>" }) }));

import { prisma } from "@/lib/db";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { addCrewMemberAsOrganiser, removeCrewMember } from "@/lib/core/crew";
import {
  assignCrewToShift,
  createShift,
  deleteShift,
  loadShiftBoard,
  loadTicketShifts,
  removeAssignment,
  resolveVolunteerEvent,
  sendShiftSchedules,
  setShiftAttendance,
  setShiftSignupEnabled,
  shiftDeskScan,
  signUpForShift,
  updateShift,
  withdrawFromShift,
  type VolunteerContext,
} from "@/lib/core/crewShifts";
import { deliverCrewShiftEmail } from "@/lib/crewShiftEmails";
import { DESK_SHIFT_ATTENDANCE_REFUSED } from "@/lib/crewShifts";
import { optOutOfEmail } from "@/lib/core/emailPreferences";
import { emailKey } from "@/lib/email/emailKey";
import { anonymiseRegistrations } from "@/lib/personalData/run";
import { loadMe } from "@/lib/mobile/account";
import { resolveEventContext } from "@/lib/mobile/organiser";
import { GET as crewHoursCsv } from "@/app/api/exports/events/[eventId]/crew-hours/route";
import { scanCrewShift, setCrewShiftAttendance, signUpForCrewShift } from "@/app/actions/crew-shifts";

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `shifts-${suffix}`;
const otherOrgSlug = `shifts-other-${suffix}`;
const startedAt = new Date();
const START = new Date("2035-03-10T09:00:00.000Z");
const END = new Date("2035-03-11T18:00:00.000Z");
const at = (hours: number) => new Date(START.getTime() + hours * 3_600_000);
let organisationId = "";
let otherOrganisationId = "";
const users: Record<"admin" | "member" | "volunteers" | "registrations" | "checkIn" | "otherAdmin" | "outsider" | "crewAccount", string> = {
  admin: "", member: "", volunteers: "", registrations: "", checkIn: "", otherAdmin: "", outsider: "", crewAccount: "",
};
let sequence = 0;

async function createEvent(organisation = organisationId) {
  return prisma.event.create({ data: {
    organisationId: organisation,
    title: `Shifts ${suffix}`,
    slug: `shifts-${suffix}-${randomUUID().slice(0, 8)}`,
    startDateTime: START,
    endDateTime: END,
    timezone: "UTC",
    status: EventStatus.PUBLISHED,
    privacyType: EventPrivacyType.PUBLIC,
    registrationMode: RegistrationMode.INDIVIDUAL,
    soloPolicy: SoloPolicy.SOLO_ALLOWED,
    page: { create: { isPublished: true } },
  } });
}

async function ctxFor(event: Event, userId = users.admin, slug = orgSlug): Promise<VolunteerContext> {
  const resolved = await resolveVolunteerEvent(userId, slug, event.id, "manage");
  if (!resolved.ok) throw new Error(resolved.error);
  return resolved.data;
}

async function addCrew(event: Event, name = "Crew Person", organisation = organisationId) {
  sequence += 1;
  const result = await addCrewMemberAsOrganiser({ organisationId: organisation, eventId: event.id, actorUserId: users.admin }, { name, email: `crew-${sequence}-${suffix}@example.test`, foodPreference: sequence % 2 ? "Vegan" : "", role: "Volunteer" });
  if (!result.ok) throw new Error(result.error);
  return prisma.eventCrewMember.findUniqueOrThrow({ where: { id: result.data.id }, include: { rsvp: true } });
}

async function addShift(ctx: VolunteerContext, overrides: Record<string, unknown> = {}) {
  const result = await createShift(ctx, { title: "Registration desk", role: "Welcome", place: "Main entrance", description: "", startsAt: at(0).toISOString(), endsAt: at(4).toISOString(), peopleNeeded: 2, ...overrides });
  if (!result.ok) throw new Error(result.error);
  return result.data.id;
}

async function guestTicket(event: Event) {
  return prisma.rSVP.create({ data: { eventId: event.id, guestEmail: `guest-${randomUUID()}@example.test`, guestName: "Guest", attendeeKey: `guest:${randomUUID()}`, status: "CONFIRMED" } });
}

describe.sequential("volunteer shifts", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: `Shifts ${suffix}`, slug: orgSlug } }),
      prisma.organisation.create({ data: { name: `Shifts other ${suffix}`, slug: otherOrgSlug } }),
    ]);
    organisationId = org.id;
    otherOrganisationId = otherOrg.id;
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      const user = await prisma.user.create({ data: { name: `${key} user`, email: `${key}-${suffix}@example.test` } });
      users[key] = user.id;
    }
    await prisma.membership.createMany({ data: [
      { userId: users.admin, organisationId, role: MembershipRole.ADMIN },
      { userId: users.member, organisationId, role: MembershipRole.MEMBER },
      { userId: users.otherAdmin, organisationId: otherOrganisationId, role: MembershipRole.ADMIN },
    ] });
  });

  beforeEach(() => {
    session.userId = null;
    mail.sendMail.mockClear();
  });

  afterAll(async () => {
    await flushWebhookEmits();
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (otherOrganisationId) await prisma.organisation.delete({ where: { id: otherOrganisationId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    await prisma.$disconnect();
  });

  it("lets owners/admins and MANAGE_VOLUNTEERS manage shifts, and nobody else", async () => {
    const event = await createEvent();
    await prisma.eventCollaborator.createMany({ data: [
      { eventId: event.id, userId: users.volunteers, permissions: [EventPermission.MANAGE_VOLUNTEERS] },
      { eventId: event.id, userId: users.registrations, permissions: [EventPermission.MANAGE_REGISTRATIONS, EventPermission.EDIT_DETAILS] },
      { eventId: event.id, userId: users.checkIn, permissions: [EventPermission.CHECK_IN] },
    ] });
    expect((await resolveVolunteerEvent(users.admin, orgSlug, event.id, "manage")).ok).toBe(true);
    expect((await resolveVolunteerEvent(users.volunteers, orgSlug, event.id, "manage")).ok).toBe(true);
    // A grant never implies another: the guest list and the desk are not shift management.
    expect(await resolveVolunteerEvent(users.registrations, orgSlug, event.id, "manage")).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await resolveVolunteerEvent(users.checkIn, orgSlug, event.id, "manage")).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await resolveVolunteerEvent(users.member, orgSlug, event.id, "manage")).toMatchObject({ ok: false, code: "FORBIDDEN" });
    // Outside the organisation the event does not exist.
    expect(await resolveVolunteerEvent(users.otherAdmin, orgSlug, event.id, "manage")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await resolveVolunteerEvent(users.otherAdmin, otherOrgSlug, event.id, "manage")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await resolveVolunteerEvent(users.outsider, orgSlug, event.id, "manage")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await resolveVolunteerEvent(null, orgSlug, event.id, "manage")).toMatchObject({ ok: false });
    // The desk's shift mode follows CHECK_IN.
    expect((await resolveVolunteerEvent(users.checkIn, orgSlug, event.id, "desk")).ok).toBe(true);
    expect(await resolveVolunteerEvent(users.volunteers, orgSlug, event.id, "desk")).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });

  it("creates, edits and deletes shifts within the event's bounds", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const id = await addShift(ctx);
    expect(await createShift(ctx, { title: "Too early", startsAt: new Date(START.getTime() - 4 * 86_400_000).toISOString(), endsAt: at(-90).toISOString(), peopleNeeded: 1 })).toMatchObject({ ok: false });
    expect(await createShift(ctx, { title: "Backwards", startsAt: at(2).toISOString(), endsAt: at(1).toISOString(), peopleNeeded: 1 })).toMatchObject({ ok: false, error: "The shift must end after it starts." });
    expect(await createShift(ctx, { title: "Too long", startsAt: at(0).toISOString(), endsAt: at(25).toISOString(), peopleNeeded: 1 })).toMatchObject({ ok: false });
    expect(await createShift(ctx, { title: "Zero", startsAt: at(0).toISOString(), endsAt: at(1).toISOString(), peopleNeeded: 0 })).toMatchObject({ ok: false });
    // Set-up before the event is fine.
    expect((await createShift(ctx, { title: "Set-up", startsAt: at(-24).toISOString(), endsAt: at(-20).toISOString(), peopleNeeded: 3 })).ok).toBe(true);
    const updated = await updateShift(ctx, id, { title: "Registration desk", role: "Welcome", place: "Side door", description: "", startsAt: at(0).toISOString(), endsAt: at(4).toISOString(), peopleNeeded: 2 }, false);
    expect(updated).toMatchObject({ ok: true, data: { notified: 0, changes: ["place"] } });
    // The database refuses an impossible shift even without the application.
    await expect(prisma.crewShift.create({ data: { eventId: event.id, title: "Bad", startsAt: at(2), endsAt: at(1) } })).rejects.toThrow();
    await expect(prisma.crewShift.create({ data: { eventId: event.id, title: "Bad", startsAt: at(0), endsAt: at(1), peopleNeeded: 501 } })).rejects.toThrow();
    // Another event's or organisation's shift is not found.
    const otherEvent = await createEvent();
    const otherCtx = await ctxFor(otherEvent);
    expect(await updateShift(otherCtx, id, { title: "Taken", startsAt: at(0).toISOString(), endsAt: at(1).toISOString(), peopleNeeded: 1 }, false)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await deleteShift(otherCtx, id)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect((await deleteShift(ctx, id)).ok).toBe(true);
    expect(await prisma.crewShift.count({ where: { id } })).toBe(0);
  });

  it("assigns crew, counts coverage, warns about clashes and never pairs another event's crew", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const [ana, ben] = [await addCrew(event, "Ana"), await addCrew(event, "Ben")];
    const morning = await addShift(ctx, { title: "Morning", startsAt: at(0).toISOString(), endsAt: at(4).toISOString(), peopleNeeded: 2 });
    const overlap = await addShift(ctx, { title: "Overlap", startsAt: at(3).toISOString(), endsAt: at(6).toISOString(), peopleNeeded: 1 });
    expect(await assignCrewToShift(ctx, morning, { crewMemberIds: [ana.id, ben.id] })).toMatchObject({ ok: true, data: { added: 2, clashes: [] } });
    // Assigning again adds nobody.
    expect(await assignCrewToShift(ctx, morning, { crewMemberIds: [ana.id] })).toMatchObject({ ok: true, data: { added: 0 } });
    expect(await assignCrewToShift(ctx, overlap, { crewMemberIds: [ana.id] })).toMatchObject({ ok: true, data: { added: 1, clashes: ["Ana"] } });
    const board = await loadShiftBoard(ctx, at(-48));
    const morningRow = board.shifts.find((shift) => shift.id === morning)!;
    expect(morningRow.coverage).toEqual({ filled: 2, needed: 2, state: "full" });
    expect(morningRow.assignments.find((a) => a.crewMemberId === ana.id)!.clash).toBe(true);
    expect(morningRow.assignments.find((a) => a.crewMemberId === ben.id)!.clash).toBe(false);
    expect(board.meals).toEqual([{ day: "2035-03-10", people: 2, food: expect.any(Array) }]);
    expect(board.crewWithShifts).toBe(2);
    // Another event's crew member is "not found", and the composite foreign key refuses the pair outright.
    const otherEvent = await createEvent();
    const stranger = await addCrew(otherEvent, "Stranger");
    expect(await assignCrewToShift(ctx, morning, { crewMemberIds: [stranger.id] })).toMatchObject({ ok: false, code: "NOT_FOUND" });
    await expect(prisma.crewShiftAssignment.create({ data: { eventId: event.id, shiftId: morning, crewMemberId: stranger.id } })).rejects.toThrow();
    await expect(prisma.crewShiftAssignment.create({ data: { eventId: otherEvent.id, shiftId: morning, crewMemberId: stranger.id } })).rejects.toThrow();
    // Taking someone off keeps the row as cancelled and frees the place; re-assigning revives it.
    const anaMorning = morningRow.assignments.find((a) => a.crewMemberId === ana.id)!;
    expect((await removeAssignment(ctx, anaMorning.id)).ok).toBe(true);
    expect((await prisma.crewShiftAssignment.findUniqueOrThrow({ where: { id: anaMorning.id } })).status).toBe(CrewShiftAssignmentStatus.CANCELLED);
    expect(await assignCrewToShift(ctx, morning, { crewMemberIds: [ana.id] })).toMatchObject({ ok: true, data: { added: 1 } });
    expect((await prisma.crewShiftAssignment.findUniqueOrThrow({ where: { id: anaMorning.id } })).status).toBe(CrewShiftAssignmentStatus.ASSIGNED);
  });

  it("records shift check-in and check-out idempotently and refuses a check-out without a check-in", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const member = await addCrew(event);
    const shift = await addShift(ctx);
    await assignCrewToShift(ctx, shift, { crewMemberIds: [member.id] });
    const assignment = await prisma.crewShiftAssignment.findFirstOrThrow({ where: { shiftId: shift } });
    expect(await setShiftAttendance(ctx, assignment.id, "checkOut")).toMatchObject({ ok: false });
    const first = await setShiftAttendance(ctx, assignment.id, "checkIn", at(0));
    const second = await setShiftAttendance(ctx, assignment.id, "checkIn", at(1));
    expect(first.ok && second.ok && first.data.checkedInAt === second.data.checkedInAt).toBe(true);
    expect(await setShiftAttendance(ctx, assignment.id, "checkOut", at(3))).toMatchObject({ ok: true, data: { checkedOutAt: at(3).toISOString() } });
    const board = await loadShiftBoard(ctx, at(10));
    expect(board.hours[0]).toMatchObject({ shifts: 1, scheduledMinutes: 240, recordedMinutes: 180, recordedShifts: 1 });
    // The CHECK constraint backs the rule.
    await expect(prisma.crewShiftAssignment.update({ where: { id: assignment.id }, data: { checkedInAt: null } })).rejects.toThrow();
    expect((await setShiftAttendance(ctx, assignment.id, "undoCheckIn")).ok).toBe(true);
    expect(await prisma.crewShiftAssignment.findUniqueOrThrow({ where: { id: assignment.id } })).toMatchObject({ checkedInAt: null, checkedOutAt: null });
  });

  it("checks crew in at the desk in shift mode and refuses guest tickets and other events' tickets", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const member = await addCrew(event, "Desk Crew");
    const shift = await addShift(ctx, { startsAt: at(1).toISOString(), endsAt: at(5).toISOString() });
    await assignCrewToShift(ctx, shift, { crewMemberIds: [member.id] });
    const guest = await guestTicket(event);
    const otherEvent = await createEvent();
    const otherCrew = await addCrew(otherEvent);
    expect(await shiftDeskScan(ctx, { rawInput: guest.checkInToken }, at(1))).toMatchObject({ ok: false, error: expect.stringContaining("guest ticket") });
    expect(await shiftDeskScan(ctx, { rawInput: otherCrew.rsvp.checkInToken }, at(1))).toMatchObject({ ok: false, error: "No crew ticket for this event matches that code." });
    expect(await shiftDeskScan(ctx, { rawInput: "not a ticket!" }, at(1))).toMatchObject({ ok: false });
    // Too early: nothing happens, and the next shift is named.
    expect(await shiftDeskScan(ctx, { rawInput: `https://events.example.test/ticket/${member.rsvp.checkInToken}` }, at(-2))).toMatchObject({ ok: true, data: { outcome: "none", next: { title: "Registration desk" } } });
    // The crew ticket's check-in code (what its QR holds); the ticket link of an older QR was scanned above.
    expect(await shiftDeskScan(ctx, { rawInput: guest.scanCode }, at(0.5))).toMatchObject({ ok: false, error: expect.stringContaining("guest ticket") });
    expect(await shiftDeskScan(ctx, { rawInput: otherCrew.rsvp.scanCode }, at(0.5))).toMatchObject({ ok: false, error: "No crew ticket for this event matches that code." });
    const checkedIn = await shiftDeskScan(ctx, { rawInput: member.rsvp.scanCode }, at(0.5));
    expect(checkedIn).toMatchObject({ ok: true, data: { outcome: "checked-in", crewMember: { name: "Desk Crew" } } });
    expect(await shiftDeskScan(ctx, { crewMemberId: member.id }, at(2))).toMatchObject({ ok: true, data: { outcome: "on-shift" } });
    // The desk scan never touches entry check-in.
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: member.rsvpId } })).checkedInAt).toBeNull();

    // Through the Server Actions: CHECK_IN reaches the desk, MANAGE_VOLUNTEERS alone does not.
    await prisma.eventCollaborator.createMany({ data: [
      { eventId: event.id, userId: users.checkIn, permissions: [EventPermission.CHECK_IN] },
      { eventId: event.id, userId: users.volunteers, permissions: [EventPermission.MANAGE_VOLUNTEERS] },
    ] });
    session.userId = users.volunteers;
    expect(await scanCrewShift({ organisationSlug: orgSlug, eventId: event.id, crewMemberId: member.id })).toMatchObject({ ok: false });
    session.userId = users.checkIn;
    expect(await scanCrewShift({ organisationSlug: orgSlug, eventId: event.id, crewMemberId: member.id })).toMatchObject({ ok: true });
    const assignment = await prisma.crewShiftAssignment.findFirstOrThrow({ where: { shiftId: shift } });
    // The board's buttons need MANAGE_VOLUNTEERS; the desk's need CHECK_IN.
    expect(await setCrewShiftAttendance({ organisationSlug: orgSlug, eventId: event.id, assignmentId: assignment.id, action: "checkOut", surface: "board" })).toMatchObject({ ok: false });
    expect(await setCrewShiftAttendance({ organisationSlug: orgSlug, eventId: event.id, assignmentId: assignment.id, action: "checkOut", surface: "desk" })).toMatchObject({ ok: true });
    session.userId = users.otherAdmin;
    expect(await setCrewShiftAttendance({ organisationSlug: otherOrgSlug, eventId: event.id, assignmentId: assignment.id, action: "undoCheckIn", surface: "board" })).toMatchObject({ ok: false, error: "Event not found." });
  });

  it("keeps the desk to a shift happening now: older check-ins and check-outs are undone only from the board", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const member = await addCrew(event, "Desk Limits");
    const shift = await addShift(ctx, { startsAt: at(1).toISOString(), endsAt: at(5).toISOString() });
    await assignCrewToShift(ctx, shift, { crewMemberIds: [member.id] });
    const assignment = await prisma.crewShiftAssignment.findFirstOrThrow({ where: { shiftId: shift } });
    const desk = (action: "checkIn" | "checkOut" | "undoCheckIn" | "undoCheckOut", now: Date) => setShiftAttendance(ctx, assignment.id, action, now, "desk");
    const refused = { ok: false, error: DESK_SHIFT_ATTENDANCE_REFUSED, code: "FORBIDDEN" };

    // Check-in only from an hour before the shift until it ends.
    expect(await desk("checkIn", at(-1))).toEqual(refused);
    expect(await desk("checkIn", at(5))).toEqual(refused);
    expect(await desk("checkIn", at(0.5))).toMatchObject({ ok: true, data: { checkedInAt: at(0.5).toISOString() } });
    // The desk takes back its own check-in within a few minutes, not later.
    expect(await desk("undoCheckIn", new Date(at(0.5).getTime() + 5 * 60_000))).toMatchObject({ ok: true, data: { checkedInAt: null } });
    expect(await desk("checkIn", at(1))).toMatchObject({ ok: true });
    expect(await desk("undoCheckIn", at(2))).toEqual(refused);
    // Check-out while the shift runs or soon after; never undone at the desk.
    expect(await desk("checkOut", at(10))).toEqual(refused);
    expect(await desk("checkOut", at(4))).toMatchObject({ ok: true, data: { checkedOutAt: at(4).toISOString() } });
    expect(await desk("undoCheckOut", at(4.01))).toEqual(refused);
    expect(await desk("undoCheckIn", at(4.01))).toEqual(refused);
    expect(await prisma.crewShiftAssignment.findUniqueOrThrow({ where: { id: assignment.id } })).toMatchObject({ checkedInAt: at(1), checkedOutAt: at(4) });

    // The board (MANAGE_VOLUNTEERS) still corrects either at any time.
    expect(await setShiftAttendance(ctx, assignment.id, "undoCheckOut", at(30))).toMatchObject({ ok: true, data: { checkedOutAt: null } });
    expect(await setShiftAttendance(ctx, assignment.id, "undoCheckIn", at(30))).toMatchObject({ ok: true, data: { checkedInAt: null } });

    // Through the Server Action, CHECK_IN alone can't undo a check-in recorded long before.
    await prisma.crewShiftAssignment.update({ where: { id: assignment.id }, data: { checkedInAt: at(1) } });
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: users.checkIn, permissions: [EventPermission.CHECK_IN] } });
    session.userId = users.checkIn;
    expect(await setCrewShiftAttendance({ organisationSlug: orgSlug, eventId: event.id, assignmentId: assignment.id, action: "undoCheckIn", surface: "desk" })).toEqual({ ok: false, error: DESK_SHIFT_ATTENDANCE_REFUSED });
    expect(await setCrewShiftAttendance({ organisationSlug: orgSlug, eventId: event.id, assignmentId: assignment.id, action: "undoCheckOut", surface: "desk" })).toEqual({ ok: false, error: DESK_SHIFT_ATTENDANCE_REFUSED });
    expect((await prisma.crewShiftAssignment.findUniqueOrThrow({ where: { id: assignment.id } })).checkedInAt).toEqual(at(1));
  });

  it("emails the crew on an edited shift only when asked and something they see changed", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const [on, off] = [await addCrew(event), await addCrew(event)];
    const shift = await addShift(ctx);
    await assignCrewToShift(ctx, shift, { crewMemberIds: [on.id, off.id] });
    const offRow = await prisma.crewShiftAssignment.findFirstOrThrow({ where: { shiftId: shift, crewMemberId: off.id } });
    await removeAssignment(ctx, offRow.id);
    const base = { title: "Registration desk", role: "Welcome", place: "Main entrance", description: "", startsAt: at(0).toISOString(), endsAt: at(4).toISOString(), peopleNeeded: 2 };
    expect(await updateShift(ctx, shift, base, true, at(-48))).toMatchObject({ ok: true, data: { notified: 0, changes: [] } });
    expect(await updateShift(ctx, shift, { ...base, peopleNeeded: 3 }, true, at(-48))).toMatchObject({ ok: true, data: { notified: 0 } });
    expect(await updateShift(ctx, shift, { ...base, place: "Hall B" }, false, at(-48))).toMatchObject({ ok: true, data: { notified: 0 } });
    const changed = await updateShift(ctx, shift, { ...base, place: "Hall C", startsAt: at(1).toISOString() }, true, at(-48));
    expect(changed).toMatchObject({ ok: true, data: { notified: 1, changes: ["place", "time"] } });
    const messages = await prisma.outboxMessage.findMany({ where: { kind: "crew-shift-change", organisationId, createdAt: { gte: startedAt } } });
    const forShift = messages.filter((message) => (message.payload as { shiftId?: string }).shiftId === shift);
    expect(forShift).toHaveLength(1);
    expect(forShift[0]!.payload).toEqual({ to: on.email, crewMemberId: on.id, shiftId: shift, changes: ["place", "time"] });
    expect(JSON.stringify(forShift[0]!.payload)).not.toContain(on.rsvp.checkInToken);

    // Delivery reads the shift as it is now and links the crew ticket.
    const outcome = await deliverCrewShiftEmail("crew-shift-change", forShift[0]!.payload, { messageId: "<test@outbox.invalid>", organisationId, now: at(-48) });
    expect(outcome).toBe("sent");
    const sent = mail.sendMail.mock.calls[0]![0] as { to: string; html: string; text: string; subject: string; headers?: Record<string, string> };
    expect(sent.to).toBe(on.email);
    // An event message: one-click unsubscribe headers and a footer link.
    expect(sent.headers?.["List-Unsubscribe"]?.startsWith(`<${publicBase}/api/email/unsubscribe?token=`)).toBe(true);
    expect(sent.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(sent.html).toContain(`${publicBase}/email/preferences/`);
    expect(sent.text).toContain(`${publicBase}/email/preferences/`);
    expect(sent.subject).toContain("Registration desk");
    expect(sent.html).toContain("Hall C");
    expect(sent.html).toContain(`/ticket/${on.rsvp.checkInToken}`);
    // Taken off since: dropped. Wrong organisation: dropped. After the shift: dropped.
    expect(await deliverCrewShiftEmail("crew-shift-change", { to: off.email, crewMemberId: off.id, shiftId: shift, changes: ["time"] }, { messageId: "<x@outbox.invalid>", organisationId, now: at(-48) })).toBe("dropped");
    expect(await deliverCrewShiftEmail("crew-shift-change", forShift[0]!.payload, { messageId: "<x@outbox.invalid>", organisationId: otherOrganisationId, now: at(-48) })).toBe("dropped");
    expect(await deliverCrewShiftEmail("crew-shift-change", forShift[0]!.payload, { messageId: "<x@outbox.invalid>", organisationId, now: at(10) })).toBe("dropped");
    expect(await deliverCrewShiftEmail("crew-shift-change", { to: on.email }, { messageId: "<x@outbox.invalid>", organisationId })).toBe("invalid");
    // Opted out of all the organisation's event messages: dropped, not sent.
    mail.sendMail.mockClear();
    await optOutOfEmail({ emailKey: emailKey(on.email), organisationId, eventId: null, category: "event_messages" });
    expect(await deliverCrewShiftEmail("crew-shift-change", forShift[0]!.payload, { messageId: "<y@outbox.invalid>", organisationId, now: at(-48) })).toBe("dropped");
    expect(mail.sendMail).not.toHaveBeenCalled();
  });

  it("sends the shift schedule to each crew member with upcoming shifts, by hand only", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const [withShifts, withoutShifts] = [await addCrew(event, "Scheduled"), await addCrew(event, "Idle")];
    expect(await sendShiftSchedules(ctx, at(-48))).toMatchObject({ ok: false });
    const a = await addShift(ctx, { title: "First" });
    const b = await addShift(ctx, { title: "Second", startsAt: at(5).toISOString(), endsAt: at(7).toISOString() });
    await assignCrewToShift(ctx, a, { crewMemberIds: [withShifts.id] });
    await assignCrewToShift(ctx, b, { crewMemberIds: [withShifts.id] });
    // Adding shifts and assignments queued nothing on its own.
    expect(await prisma.outboxMessage.count({ where: { kind: "crew-shift-schedule", organisationId, createdAt: { gte: startedAt }, payload: { path: ["crewMemberId"], equals: withShifts.id } } })).toBe(0);
    expect(await sendShiftSchedules(ctx, at(-48))).toMatchObject({ ok: true, data: { queued: 1 } });
    const message = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "crew-shift-schedule", organisationId, payload: { path: ["crewMemberId"], equals: withShifts.id } } });
    expect(message.status).toBe(OutboxStatus.PENDING);
    expect(message.payload).toEqual({ to: withShifts.email, crewMemberId: withShifts.id });
    expect(await prisma.outboxMessage.count({ where: { kind: "crew-shift-schedule", payload: { path: ["crewMemberId"], equals: withoutShifts.id } } })).toBe(0);
    expect(await deliverCrewShiftEmail("crew-shift-schedule", message.payload, { messageId: "<s@outbox.invalid>", organisationId, now: at(-48) })).toBe("sent");
    const sent = mail.sendMail.mock.calls[0]![0] as { html: string; text: string; headers?: Record<string, string> };
    expect(sent.html).toContain("First");
    expect(sent.html).toContain("Second");
    expect(sent.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(sent.html).toContain(`${publicBase}/email/preferences/`);
    // Pressing again while that schedule still waits in the outbox skips the person.
    expect(await sendShiftSchedules(ctx, at(-48))).toMatchObject({ ok: true, data: { queued: 0, skipped: 1 } });
    // Two coordinators pressing at once queue one more between them, not two.
    await prisma.outboxMessage.updateMany({ where: { id: message.id }, data: { status: OutboxStatus.SENT, sentAt: new Date() } });
    const both = await Promise.all([sendShiftSchedules(ctx, at(-48)), sendShiftSchedules(ctx, at(-48))]);
    expect(both.map((result) => (result.ok ? result.data.queued : -1)).sort()).toEqual([0, 1]);
    expect(await prisma.outboxMessage.count({ where: { kind: "crew-shift-schedule", organisationId, status: OutboxStatus.PENDING, payload: { path: ["crewMemberId"], equals: withShifts.id } } })).toBe(1);
    // A crew member who unsubscribed from this event's emails is dropped, not sent.
    mail.sendMail.mockClear();
    await optOutOfEmail({ emailKey: emailKey(withShifts.email), organisationId, eventId: event.id, category: "event_messages" });
    expect(await deliverCrewShiftEmail("crew-shift-schedule", message.payload, { messageId: "<s3@outbox.invalid>", organisationId, now: at(-48) })).toBe("dropped");
    expect(mail.sendMail).not.toHaveBeenCalled();
    // A cancelled event sends no schedule.
    await prisma.event.update({ where: { id: event.id }, data: { status: EventStatus.CANCELLED } });
    expect(await deliverCrewShiftEmail("crew-shift-schedule", message.payload, { messageId: "<s2@outbox.invalid>", organisationId, now: at(-48) })).toBe("dropped");
  });

  it("lets crew sign up for open shifts from their ticket only when allowed, within capacity and without clashes", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const [ana, ben, cy] = [await addCrew(event, "Ana"), await addCrew(event, "Ben"), await addCrew(event, "Cy")];
    const open = await addShift(ctx, { title: "Open", peopleNeeded: 1 });
    const later = await addShift(ctx, { title: "Overlapping", startsAt: at(2).toISOString(), endsAt: at(6).toISOString(), peopleNeeded: 5 });
    const now = at(-48);
    expect(await signUpForShift(ana.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: false, error: expect.stringContaining("not opened shift sign-up") });
    expect((await loadTicketShifts(ana.rsvpId, now))!.openShifts).toBeNull();
    await setShiftSignupEnabled(ctx, true);
    const ticket = await loadTicketShifts(ana.rsvpId, now);
    expect(ticket!.openShifts!.map((shift) => shift.title)).toEqual(["Open", "Overlapping"]);
    // The ticket never says who else is on a shift.
    expect(JSON.stringify(ticket)).not.toContain("Ben");
    expect(await signUpForShift(ana.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: true });
    // Signing up twice is a no-op.
    expect(await signUpForShift(ana.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: true });
    expect(await signUpForShift(ben.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: false, error: "This shift has all the people it needs." });
    expect(await signUpForShift(ana.rsvp.checkInToken, null, later, now)).toMatchObject({ ok: false, error: "This shift overlaps one of your shifts." });
    // A guest ticket, a malformed token, another event's shift and a started shift are refused.
    const guest = await guestTicket(event);
    expect(await signUpForShift(guest.checkInToken, null, later, now)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await signUpForShift("bad token", null, later, now)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    const otherEvent = await createEvent();
    const otherShift = await addShift(await ctxFor(otherEvent));
    expect(await signUpForShift(ben.rsvp.checkInToken, null, otherShift, now)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await signUpForShift(ben.rsvp.checkInToken, null, later, at(3))).toMatchObject({ ok: false, error: "This shift has already started." });
    // Withdraw: own sign-ups before the start only; organiser assignments stay.
    await assignCrewToShift(ctx, later, { crewMemberIds: [cy.id] });
    expect(await withdrawFromShift(cy.rsvp.checkInToken, null, later, now)).toMatchObject({ ok: false, error: expect.stringContaining("organisers put you") });
    expect(await withdrawFromShift(ana.rsvp.checkInToken, null, open, at(1))).toMatchObject({ ok: false, error: "This shift has already started." });
    expect(await withdrawFromShift(ana.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: true });
    expect(await signUpForShift(ben.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: true });
    // Turning sign-up off stops new sign-ups, not withdrawals, and the ticket agrees.
    await setShiftSignupEnabled(ctx, false);
    expect((await loadTicketShifts(ben.rsvpId, now))!.myShifts.find((shift) => shift.id === open)).toMatchObject({ status: "SIGNED_UP", canWithdraw: true });
    expect(await withdrawFromShift(ben.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: true });
    expect(await signUpForShift(ben.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: false, error: expect.stringContaining("not opened shift sign-up") });
    await setShiftSignupEnabled(ctx, true);
    expect(await signUpForShift(ben.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: true });
    // An account-linked crew ticket needs that account signed in.
    await prisma.rSVP.update({ where: { id: cy.rsvpId }, data: { userId: users.crewAccount } });
    expect(await signUpForShift(cy.rsvp.checkInToken, null, open, now)).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await signUpForShift(cy.rsvp.checkInToken, users.outsider, open, now)).toMatchObject({ ok: false, code: "FORBIDDEN" });
    session.userId = users.crewAccount;
    expect(await signUpForCrewShift({ ticketToken: cy.rsvp.checkInToken, shiftId: open })).toMatchObject({ ok: false, error: "This shift has all the people it needs." });
  });

  it("keeps a crew member an organiser took off a shift from signing back up", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const [dee, eli] = [await addCrew(event, "Dee"), await addCrew(event, "Eli")];
    const shift = await addShift(ctx, { title: "Stage door", peopleNeeded: 3 });
    const now = at(-48);
    await setShiftSignupEnabled(ctx, true);
    expect(await signUpForShift(dee.rsvp.checkInToken, null, shift, now)).toMatchObject({ ok: true });
    expect(await signUpForShift(eli.rsvp.checkInToken, null, shift, now)).toMatchObject({ ok: true });
    const deeRow = await prisma.crewShiftAssignment.findFirstOrThrow({ where: { shiftId: shift, crewMemberId: dee.id } });
    await setShiftAttendance(ctx, deeRow.id, "checkIn", at(0));
    expect(await removeAssignment(ctx, deeRow.id)).toMatchObject({ ok: true });
    // Eli withdraws themselves; that one may sign up again.
    expect(await withdrawFromShift(eli.rsvp.checkInToken, null, shift, now)).toMatchObject({ ok: true });
    const board = await loadShiftBoard(ctx, now);
    const cancelled = board.shifts.find((row) => row.id === shift)!.assignments.filter((row) => row.status === CrewShiftAssignmentStatus.CANCELLED);
    expect(cancelled.map((row) => [row.name, row.removedByOrganiser]).sort()).toEqual([["Dee", true], ["Eli", false]]);
    // The removed person no longer sees it among open shifts and can't sign back up; the history stays.
    expect((await loadTicketShifts(dee.rsvpId, now))!.openShifts!.map((row) => row.id)).not.toContain(shift);
    expect((await loadTicketShifts(eli.rsvpId, now))!.openShifts!.map((row) => row.id)).toContain(shift);
    expect(await signUpForShift(dee.rsvp.checkInToken, null, shift, now)).toMatchObject({ ok: false, error: expect.stringContaining("took you off") });
    const kept = await prisma.crewShiftAssignment.findUniqueOrThrow({ where: { id: deeRow.id } });
    expect(kept).toMatchObject({ status: CrewShiftAssignmentStatus.CANCELLED });
    expect(kept.checkedInAt).not.toBeNull();
    expect(kept.removedByOrganiserAt).not.toBeNull();
    expect(await signUpForShift(eli.rsvp.checkInToken, null, shift, now)).toMatchObject({ ok: true });
    // Only a cancelled row can carry the removal (database CHECK).
    await expect(prisma.crewShiftAssignment.update({ where: { id: deeRow.id }, data: { status: CrewShiftAssignmentStatus.ASSIGNED } })).rejects.toThrow();
    // Assigning them again clears the removal.
    expect(await assignCrewToShift(ctx, shift, { crewMemberIds: [dee.id] })).toMatchObject({ ok: true, data: { added: 1 } });
    expect(await prisma.crewShiftAssignment.findUniqueOrThrow({ where: { id: deeRow.id } })).toMatchObject({ status: CrewShiftAssignmentStatus.ASSIGNED, removedByOrganiserAt: null, checkedInAt: null });
  });

  it("gives the last place to exactly one of many concurrent sign-ups", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    await setShiftSignupEnabled(ctx, true);
    const crew = [];
    for (let i = 0; i < 6; i += 1) crew.push(await addCrew(event, `Racer ${i}`));
    const shift = await addShift(ctx, { title: "Last place", peopleNeeded: 1 });
    const results = await Promise.all(crew.map((member) => signUpForShift(member.rsvp.checkInToken, null, shift, at(-48))));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await prisma.crewShiftAssignment.count({ where: { shiftId: shift, status: { not: CrewShiftAssignmentStatus.CANCELLED } } })).toBe(1);
  });

  it("refuses one person's concurrent sign-ups for two overlapping shifts", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    await setShiftSignupEnabled(ctx, true);
    const member = await addCrew(event);
    const first = await addShift(ctx, { title: "A", peopleNeeded: 5 });
    const second = await addShift(ctx, { title: "B", startsAt: at(1).toISOString(), endsAt: at(3).toISOString(), peopleNeeded: 5 });
    const results = await Promise.all([signUpForShift(member.rsvp.checkInToken, null, first, at(-48)), signUpForShift(member.rsvp.checkInToken, null, second, at(-48))]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it("follows the crew member: removed with them, and nameless once anonymised", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const [gone, anonymous] = [await addCrew(event, "Gone"), await addCrew(event, "Anonymous")];
    const shift = await addShift(ctx);
    await assignCrewToShift(ctx, shift, { crewMemberIds: [gone.id, anonymous.id] });
    expect((await removeCrewMember({ organisationId, eventId: event.id, actorUserId: users.admin }, gone.id)).ok).toBe(true);
    expect(await prisma.crewShiftAssignment.count({ where: { crewMemberId: gone.id } })).toBe(0);
    await anonymiseRegistrations(prisma, [anonymous.rsvpId]);
    const row = await prisma.crewShiftAssignment.findFirstOrThrow({ where: { crewMemberId: anonymous.id }, include: { crewMember: true } });
    expect(row.status).toBe(CrewShiftAssignmentStatus.ASSIGNED);
    expect(row.crewMember.name).not.toBe("Anonymous");
  });

  it("serves the hours CSV only to shift managers of the event", async () => {
    const event = await createEvent();
    const ctx = await ctxFor(event);
    const member = await addCrew(event, "=Formula Name");
    const shift = await addShift(ctx);
    await assignCrewToShift(ctx, shift, { crewMemberIds: [member.id] });
    const call = () => crewHoursCsv(new Request(`http://localhost/api/exports/events/${event.id}/crew-hours`), { params: Promise.resolve({ eventId: event.id }) });
    session.userId = null;
    expect((await call()).status).toBe(404);
    session.userId = users.member;
    expect((await call()).status).toBe(404);
    session.userId = users.otherAdmin;
    expect((await call()).status).toBe(404);
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: users.registrations, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
    session.userId = users.registrations;
    expect((await call()).status).toBe(404);
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: users.volunteers, permissions: [EventPermission.MANAGE_VOLUNTEERS] } });
    session.userId = users.volunteers;
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.text();
    expect(body).toContain("Scheduled hours");
    expect(body).toContain("'=Formula Name");
    expect(body).toContain(member.email);
    expect(body).not.toContain(member.rsvp.checkInToken);
  });

  it("keeps MANAGE_VOLUNTEERS out of the mobile API, like JUDGE", async () => {
    const event = await createEvent();
    await prisma.eventCollaborator.create({ data: { eventId: event.id, userId: users.outsider, permissions: [EventPermission.MANAGE_VOLUNTEERS] } });
    const me = await loadMe(users.outsider, "https://events.example.test");
    expect(me.collaborations.some((grant) => grant.eventId === event.id)).toBe(false);
    expect(await resolveEventContext(users.outsider, orgSlug, event.id)).toBeNull();
    await prisma.eventCollaborator.updateMany({ where: { eventId: event.id, userId: users.outsider }, data: { permissions: [EventPermission.MANAGE_VOLUNTEERS, EventPermission.CHECK_IN] } });
    const again = await loadMe(users.outsider, "https://events.example.test");
    expect(again.collaborations.find((grant) => grant.eventId === event.id)!.permissions).toEqual([EventPermission.CHECK_IN]);
    expect(await resolveEventContext(users.outsider, orgSlug, event.id)).not.toBeNull();
    await prisma.eventCollaborator.deleteMany({ where: { eventId: event.id, userId: users.outsider } });
  });
});
