import "server-only";

import { CrewShiftAssignmentStatus, EventPermission, EventStatus, Prisma, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { z } from "@/lib/zod";
import { canAccessEvent, canViewEventDashboard } from "@/lib/eventAccess";
import { parseCheckInPayload } from "@/lib/checkIn";
import { scannedTicketWhere } from "@/lib/core/passScan";
import { ticketTokenSchema } from "@/lib/validators";
import { escapeLikePattern } from "@/lib/core/teams";
import { MAX_CREW_MEMBERS, summariseFoodPreferences } from "@/lib/core/crew";
import { CREW_SHIFT_SCHEDULE_KIND, enqueueCrewShiftChanges, enqueueCrewShiftSchedules, type ShiftChangeField } from "@/lib/crewShiftEmails";
import {
  MAX_HOURS_OVERRIDE_MINUTES,
  MAX_PEOPLE_NEEDED,
  MAX_SHIFTS_PER_EVENT,
  crewByDay,
  crewHoursReport,
  DESK_SHIFT_ATTENDANCE_REFUSED,
  deskMayChangeShiftAttendance,
  findClashes,
  isActiveStatus,
  recordedMinutes,
  resolveShiftScan,
  shiftChangeSummary,
  shiftCoverage,
  shiftInputSchema,
  shiftOpenForCrew,
  shiftWithinEvent,
  shiftsOverlap,
  type Coverage,
  type CrewShiftStatus,
  type HoursRow,
} from "@/lib/crewShifts";

/*
 * Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): the mutation core behind the
 * shift board (Guests → Shifts), the check-in desk's shift mode and the crew
 * ticket's My shifts. Server Actions in app/actions/crew-shifts.ts and the
 * hours CSV route are thin wrappers.
 *
 * - The board, assignments, hours, the sign-up switch and shift emails need
 *   organisation OWNER/ADMIN or the event's MANAGE_VOLUNTEERS grant.
 * - Shift check-in from the desk needs CHECK_IN (the desk's own rule); the
 *   board's check-in buttons need MANAGE_VOLUNTEERS.
 * - Crew act on their own shifts with their crew ticket token, the same
 *   capability the ticket page already is. An account-linked crew ticket also
 *   needs that account signed in, as for cancelling a registration.
 *
 * Every function re-scopes rows to the event (and the event to the
 * organisation), so ids from another event or tenant are "not found". The
 * composite foreign keys on CrewShiftAssignment guarantee a shift and a crew
 * member of different events can never be paired.
 */

export type ShiftResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string; code?: "NOT_FOUND" | "FORBIDDEN" };

const fail = (error: string, code?: "NOT_FOUND" | "FORBIDDEN"): { ok: false; error: string; code?: "NOT_FOUND" | "FORBIDDEN" } => ({ ok: false, error, ...(code ? { code } : {}) });

export const SHIFT_NOT_FOUND = "Shift not found.";
export const REMOVED_BY_ORGANISER = "The organisers took you off this shift. Ask them if you can still work it.";
const EVENT_NOT_FOUND = "Event not found.";
const NO_MANAGE = "You do not have permission to manage volunteer shifts for this event.";
const NO_DESK = "You do not have permission to operate check-in.";
const TICKET_NOT_FOUND = "This crew ticket is no longer valid.";
const SIGN_IN_FIRST = "Sign in to the account you registered with to change your shifts.";
/** Assignments read for one board; far above any real rota (500 crew × many shifts would be a roster, not a board). */
const MAX_BOARD_ASSIGNMENTS = 10_000;
const MAX_ASSIGN_AT_ONCE = 50;

export type VolunteerContext = {
  userId: string;
  organisationId: string;
  orgSlug: string;
  eventId: string;
  eventSlug: string;
  event: { title: string; timezone: string; status: EventStatus; startDateTime: Date; endDateTime: Date; crewShiftSignupEnabled: boolean };
};

const eventSelect = { id: true, slug: true, title: true, timezone: true, status: true, startDateTime: true, endDateTime: true, crewShiftSignupEnabled: true } as const;

/**
 * Resolve one event of the organisation for volunteer work. `manage` needs
 * MANAGE_VOLUNTEERS; `desk` needs CHECK_IN. An event outside the
 * organisation, or one the caller cannot open at all, is NOT_FOUND.
 */
export async function resolveVolunteerEvent(userId: string | null, organisationSlug: string, eventId: string, need: "manage" | "desk"): Promise<ShiftResult<VolunteerContext>> {
  if (!userId) return fail("You must be signed in.", "FORBIDDEN");
  if (!organisationSlug || organisationSlug.length > 128 || !eventId || eventId.length > 128) return fail(EVENT_NOT_FOUND, "NOT_FOUND");
  const org = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true, slug: true } });
  if (!org) return fail(EVENT_NOT_FOUND, "NOT_FOUND");
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId: org.id }, select: eventSelect });
  if (!event) return fail(EVENT_NOT_FOUND, "NOT_FOUND");
  const permission = need === "manage" ? EventPermission.MANAGE_VOLUNTEERS : EventPermission.CHECK_IN;
  if (!(await canAccessEvent({ userId, organisationId: org.id, eventId: event.id, permission }))) {
    if (!(await canViewEventDashboard({ userId, organisationId: org.id, eventId: event.id }))) return fail(EVENT_NOT_FOUND, "NOT_FOUND");
    return fail(need === "manage" ? NO_MANAGE : NO_DESK, "FORBIDDEN");
  }
  const { id, slug, ...rest } = event;
  return { ok: true, data: { userId, organisationId: org.id, orgSlug: org.slug, eventId: id, eventSlug: slug, event: rest } };
}

/* ---------------------------------------------------------------------------
 * Board
 * ------------------------------------------------------------------------- */

export type BoardAssignment = {
  id: string;
  crewMemberId: string;
  name: string;
  status: CrewShiftStatus;
  checkedInAt: string | null;
  checkedOutAt: string | null;
  hoursOverrideMinutes: number | null;
  recordedMinutes: number | null;
  /** Overlaps another active shift of the same crew member. */
  clash: boolean;
  /** Cancelled because an organiser took them off (not a self-withdrawal). */
  removedByOrganiser: boolean;
};

export type BoardShift = {
  id: string;
  title: string;
  role: string;
  place: string;
  description: string;
  startsAt: string;
  endsAt: string;
  peopleNeeded: number;
  coverage: Coverage;
  /** Active first (in sign-up order), then cancelled. */
  assignments: BoardAssignment[];
};

export type ShiftCrewOption = { id: string; name: string; email: string; role: string };

export type ShiftBoard = {
  shifts: BoardShift[];
  crew: ShiftCrewOption[];
  signupEnabled: boolean;
  /** Crew on shifts each day (one meal each), with their food preferences grouped. */
  meals: Array<{ day: string; people: number; food: Array<{ label: string; count: number }> }>;
  hours: HoursRow[];
  /** Crew members with at least one active shift (who "Send shift schedule" reaches). */
  crewWithShifts: number;
  timezone: string;
};

const assignmentSelect = {
  id: true,
  crewMemberId: true,
  status: true,
  checkedInAt: true,
  checkedOutAt: true,
  hoursOverrideMinutes: true,
  removedByOrganiserAt: true,
  createdAt: true,
} as const satisfies Prisma.CrewShiftAssignmentSelect;

export async function loadShiftBoard(ctx: VolunteerContext, now: Date = new Date()): Promise<ShiftBoard> {
  const [shifts, crew, assignments] = await Promise.all([
    prisma.crewShift.findMany({
      where: { eventId: ctx.eventId, event: { organisationId: ctx.organisationId } },
      orderBy: [{ startsAt: "asc" }, { endsAt: "asc" }, { id: "asc" }],
      take: MAX_SHIFTS_PER_EVENT,
      select: { id: true, title: true, role: true, place: true, description: true, startsAt: true, endsAt: true, peopleNeeded: true },
    }),
    prisma.eventCrewMember.findMany({
      where: { eventId: ctx.eventId, event: { organisationId: ctx.organisationId } },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      take: MAX_CREW_MEMBERS,
      select: { id: true, name: true, email: true, role: true, foodPreference: true },
    }),
    prisma.crewShiftAssignment.findMany({
      where: { eventId: ctx.eventId, shift: { event: { organisationId: ctx.organisationId } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: MAX_BOARD_ASSIGNMENTS,
      select: { ...assignmentSelect, shiftId: true },
    }),
  ]);
  const shiftById = new Map(shifts.map((shift) => [shift.id, shift]));
  const memberById = new Map(crew.map((member) => [member.id, member]));
  const timed = assignments.flatMap((assignment) => {
    const shift = shiftById.get(assignment.shiftId);
    const member = memberById.get(assignment.crewMemberId);
    return shift && member ? [{ ...assignment, startsAt: shift.startsAt, endsAt: shift.endsAt, foodPreference: member.foodPreference }] : [];
  });
  const clashes = findClashes(timed);
  const byShift = new Map<string, BoardAssignment[]>();
  for (const assignment of timed) {
    const list = byShift.get(assignment.shiftId) ?? [];
    list.push({
      id: assignment.id,
      crewMemberId: assignment.crewMemberId,
      name: memberById.get(assignment.crewMemberId)!.name,
      status: assignment.status,
      checkedInAt: assignment.checkedInAt?.toISOString() ?? null,
      checkedOutAt: assignment.checkedOutAt?.toISOString() ?? null,
      hoursOverrideMinutes: assignment.hoursOverrideMinutes,
      recordedMinutes: recordedMinutes(assignment, assignment, now),
      clash: clashes.has(`${assignment.crewMemberId}:${assignment.shiftId}`),
      removedByOrganiser: assignment.removedByOrganiserAt !== null,
    });
    byShift.set(assignment.shiftId, list);
  }
  const boardShifts: BoardShift[] = shifts.map((shift) => {
    const list = byShift.get(shift.id) ?? [];
    const active = list.filter((assignment) => isActiveStatus(assignment.status));
    return {
      id: shift.id,
      title: shift.title,
      role: shift.role,
      place: shift.place,
      description: shift.description,
      startsAt: shift.startsAt.toISOString(),
      endsAt: shift.endsAt.toISOString(),
      peopleNeeded: shift.peopleNeeded,
      coverage: shiftCoverage(active.length, shift.peopleNeeded),
      assignments: [...active, ...list.filter((assignment) => !isActiveStatus(assignment.status))],
    };
  });
  const meals = crewByDay(timed, ctx.event.timezone).map((day) => ({ day: day.day, people: day.people, food: summariseFoodPreferences(day.foodPreferences) }));
  const hours = crewHoursReport(crew, timed, now);
  return {
    shifts: boardShifts,
    crew: crew.map((member) => ({ id: member.id, name: member.name, email: member.email, role: member.role })),
    signupEnabled: ctx.event.crewShiftSignupEnabled,
    meals,
    hours,
    crewWithShifts: hours.length,
    timezone: ctx.event.timezone,
  };
}

/** The hours report for the CSV, read the same way as the board. */
export async function loadCrewHours(ctx: VolunteerContext, now: Date = new Date()): Promise<HoursRow[]> {
  const [crew, assignments] = await Promise.all([
    prisma.eventCrewMember.findMany({ where: { eventId: ctx.eventId, event: { organisationId: ctx.organisationId } }, take: MAX_CREW_MEMBERS, select: { id: true, name: true, email: true, role: true } }),
    prisma.crewShiftAssignment.findMany({
      where: { eventId: ctx.eventId, status: { not: CrewShiftAssignmentStatus.CANCELLED }, shift: { event: { organisationId: ctx.organisationId } } },
      take: MAX_BOARD_ASSIGNMENTS,
      select: { crewMemberId: true, status: true, checkedInAt: true, checkedOutAt: true, hoursOverrideMinutes: true, shift: { select: { startsAt: true, endsAt: true } } },
    }),
  ]);
  return crewHoursReport(crew, assignments.map(({ shift, ...rest }) => ({ ...rest, ...shift })), now);
}

/* ---------------------------------------------------------------------------
 * Shifts
 * ------------------------------------------------------------------------- */

function parseShift(input: unknown, event: VolunteerContext["event"]): ShiftResult<{ title: string; role: string; place: string; description: string; startsAt: Date; endsAt: Date; peopleNeeded: number }> {
  const parsed = shiftInputSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the shift's details.");
  const data = { ...parsed.data, startsAt: new Date(parsed.data.startsAt), endsAt: new Date(parsed.data.endsAt) };
  if (!shiftWithinEvent(data, event)) return fail("Shifts must fall within the event, or up to 3 days before or after it.");
  return { ok: true, data };
}

export async function createShift(ctx: VolunteerContext, input: unknown): Promise<ShiftResult<{ id: string }>> {
  const parsed = parseShift(input, ctx.event);
  if (!parsed.ok) return parsed;
  return prisma.$transaction(async (tx) => {
    // The event row lock serialises shift creation per event, so the cap holds.
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.eventId} FOR NO KEY UPDATE`;
    if ((await tx.crewShift.count({ where: { eventId: ctx.eventId } })) >= MAX_SHIFTS_PER_EVENT) return fail(`An event can have up to ${MAX_SHIFTS_PER_EVENT} shifts.`);
    const shift = await tx.crewShift.create({ data: { eventId: ctx.eventId, ...parsed.data }, select: { id: true } });
    return { ok: true as const, data: { id: shift.id } };
  });
}

async function lockShift(tx: Prisma.TransactionClient, ctx: VolunteerContext, shiftId: string) {
  if (!shiftId || shiftId.length > 128) return null;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "CrewShift" WHERE "id" = ${shiftId} AND "eventId" = ${ctx.eventId} FOR UPDATE`;
  if (rows.length === 0) return null;
  return tx.crewShift.findUnique({ where: { id: shiftId }, select: { id: true, title: true, role: true, place: true, description: true, startsAt: true, endsAt: true, peopleNeeded: true } });
}

/**
 * Save a shift. With `notify`, the crew on it are emailed what changed
 * (title, role, place, time or description); nothing is sent when nothing
 * they would see changed, or once the shift is over.
 */
export async function updateShift(ctx: VolunteerContext, shiftId: string, input: unknown, notify: boolean, now: Date = new Date()): Promise<ShiftResult<{ notified: number; changes: ShiftChangeField[] }>> {
  const parsed = parseShift(input, ctx.event);
  if (!parsed.ok) return parsed;
  return prisma.$transaction(async (tx) => {
    const before = await lockShift(tx, ctx, shiftId);
    if (!before) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
    await tx.crewShift.update({ where: { id: before.id }, data: parsed.data });
    const changes = shiftChangeSummary(before, parsed.data);
    let notified = 0;
    if (notify && changes.length > 0 && parsed.data.endsAt > now && ctx.event.status !== EventStatus.CANCELLED) {
      const people = await tx.crewShiftAssignment.findMany({
        where: { shiftId: before.id, status: { not: CrewShiftAssignmentStatus.CANCELLED } },
        select: { crewMemberId: true, crewMember: { select: { email: true } } },
      });
      await enqueueCrewShiftChanges(tx, ctx.organisationId, people.map((person) => ({ to: person.crewMember.email, crewMemberId: person.crewMemberId, shiftId: before.id, changes })));
      notified = people.length;
    }
    return { ok: true as const, data: { notified, changes } };
  });
}

export async function deleteShift(ctx: VolunteerContext, shiftId: string): Promise<ShiftResult<{ title: string }>> {
  if (!shiftId || shiftId.length > 128) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
  const shift = await prisma.crewShift.findFirst({ where: { id: shiftId, eventId: ctx.eventId, event: { organisationId: ctx.organisationId } }, select: { id: true, title: true } });
  if (!shift) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
  // Assignments cascade with the shift.
  const removed = await prisma.crewShift.deleteMany({ where: { id: shift.id, eventId: ctx.eventId } });
  return removed.count === 1 ? { ok: true, data: { title: shift.title } } : fail(SHIFT_NOT_FOUND, "NOT_FOUND");
}

export async function setShiftSignupEnabled(ctx: VolunteerContext, enabled: boolean): Promise<ShiftResult> {
  const updated = await prisma.event.updateMany({ where: { id: ctx.eventId, organisationId: ctx.organisationId }, data: { crewShiftSignupEnabled: enabled } });
  return updated.count === 1 ? { ok: true, data: undefined } : fail(EVENT_NOT_FOUND, "NOT_FOUND");
}

/* ---------------------------------------------------------------------------
 * Assignments
 * ------------------------------------------------------------------------- */

export const assignCrewSchema = z.object({ crewMemberIds: z.array(z.string().min(1).max(128)).min(1, "Choose at least one crew member.").max(MAX_ASSIGN_AT_ONCE) }).strict();

/**
 * Put crew members on a shift. An organiser may go past the people needed
 * and may double-book; the result names who now clashes so the board can
 * warn. A cancelled assignment is revived as ASSIGNED with its times cleared.
 */
export async function assignCrewToShift(ctx: VolunteerContext, shiftId: string, input: unknown): Promise<ShiftResult<{ added: number; clashes: string[] }>> {
  const parsed = assignCrewSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Choose crew members to assign.");
  const ids = [...new Set(parsed.data.crewMemberIds)];
  return prisma.$transaction(async (tx) => {
    const shift = await lockShift(tx, ctx, shiftId);
    if (!shift) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
    const members = await tx.eventCrewMember.findMany({ where: { id: { in: ids }, eventId: ctx.eventId }, select: { id: true, name: true } });
    if (members.length !== ids.length) return fail("Crew member not found.", "NOT_FOUND");
    const existing = await tx.crewShiftAssignment.findMany({ where: { shiftId: shift.id, crewMemberId: { in: ids } }, select: { id: true, crewMemberId: true, status: true } });
    const existingBy = new Map(existing.map((row) => [row.crewMemberId, row]));
    const activeCount = await tx.crewShiftAssignment.count({ where: { shiftId: shift.id, status: { not: CrewShiftAssignmentStatus.CANCELLED } } });
    const toAdd = members.filter((member) => !(existingBy.get(member.id) && isActiveStatus(existingBy.get(member.id)!.status)));
    if (activeCount + toAdd.length > MAX_PEOPLE_NEEDED) return fail(`A shift can have up to ${MAX_PEOPLE_NEEDED} people.`);
    for (const member of toAdd) {
      const row = existingBy.get(member.id);
      if (row) {
        await tx.crewShiftAssignment.update({ where: { id: row.id }, data: { status: CrewShiftAssignmentStatus.ASSIGNED, checkedInAt: null, checkedOutAt: null, hoursOverrideMinutes: null, removedByOrganiserAt: null } });
      } else {
        await tx.crewShiftAssignment.create({ data: { eventId: ctx.eventId, shiftId: shift.id, crewMemberId: member.id, status: CrewShiftAssignmentStatus.ASSIGNED } });
      }
    }
    // Clash warnings for the people just added.
    const others = await tx.crewShiftAssignment.findMany({
      where: { crewMemberId: { in: toAdd.map((member) => member.id) }, shiftId: { not: shift.id }, status: { not: CrewShiftAssignmentStatus.CANCELLED } },
      select: { crewMemberId: true, shift: { select: { startsAt: true, endsAt: true } } },
    });
    const clashing = new Set(others.filter((other) => shiftsOverlap(other.shift, shift)).map((other) => other.crewMemberId));
    return { ok: true as const, data: { added: toAdd.length, clashes: toAdd.filter((member) => clashing.has(member.id)).map((member) => member.name) } };
  });
}

async function findAssignment(ctx: VolunteerContext, assignmentId: string) {
  if (!assignmentId || assignmentId.length > 128) return null;
  return prisma.crewShiftAssignment.findFirst({
    where: { id: assignmentId, eventId: ctx.eventId, shift: { event: { organisationId: ctx.organisationId } } },
    select: { id: true, status: true, crewMemberId: true, checkedInAt: true, checkedOutAt: true, shift: { select: { id: true, title: true, startsAt: true, endsAt: true } }, crewMember: { select: { name: true } } },
  });
}

/**
 * Take someone off a shift. The row stays as CANCELLED, marked as removed by
 * an organiser, so the board shows who was taken off and the person can't
 * sign straight back up from their crew ticket (only assigning them again
 * undoes it). Taking off someone already cancelled (a self-withdrawal) marks
 * it the same way.
 */
export async function removeAssignment(ctx: VolunteerContext, assignmentId: string, now: Date = new Date()): Promise<ShiftResult<{ name: string; shiftTitle: string }>> {
  const assignment = await findAssignment(ctx, assignmentId);
  if (!assignment) return fail("Assignment not found.", "NOT_FOUND");
  await prisma.crewShiftAssignment.updateMany({
    where: { id: assignment.id, eventId: ctx.eventId, removedByOrganiserAt: null },
    data: { status: CrewShiftAssignmentStatus.CANCELLED, removedByOrganiserAt: now },
  });
  return { ok: true, data: { name: assignment.crewMember.name, shiftTitle: assignment.shift.title } };
}

export const SHIFT_ATTENDANCE_ACTIONS = ["checkIn", "checkOut", "undoCheckIn", "undoCheckOut"] as const;
export type ShiftAttendanceAction = (typeof SHIFT_ATTENDANCE_ACTIONS)[number];

/**
 * Check a crew member in to or out of a shift, or undo either. Conditional
 * updates make every action idempotent: a second check-in keeps the first
 * time, and a check-out needs a check-in (the CHECK constraint agrees).
 *
 * `surface: "desk"` is the check-in desk (CHECK_IN, resolved by the caller
 * with `resolveVolunteerEvent(…, "desk")`): it may only check in or out of
 * a shift happening now and undo a check-in it just made
 * (`deskMayChangeShiftAttendance`); everything else needs the board's
 * MANAGE_VOLUNTEERS. The default `"board"` must only be used after the
 * `"manage"` check.
 */
export async function setShiftAttendance(
  ctx: VolunteerContext,
  assignmentId: string,
  action: ShiftAttendanceAction,
  now: Date = new Date(),
  surface: "board" | "desk" = "board",
): Promise<ShiftResult<{ name: string; shiftTitle: string; checkedInAt: string | null; checkedOutAt: string | null }>> {
  const assignment = await findAssignment(ctx, assignmentId);
  if (!assignment) return fail("Assignment not found.", "NOT_FOUND");
  if (!isActiveStatus(assignment.status) && (action === "checkIn" || action === "checkOut")) return fail("This person is no longer on the shift.");
  if (surface === "desk" && !deskMayChangeShiftAttendance({ ...assignment, startsAt: assignment.shift.startsAt, endsAt: assignment.shift.endsAt }, action, now)) {
    return fail(DESK_SHIFT_ATTENDANCE_REFUSED, "FORBIDDEN");
  }
  // The desk's undo only takes back the check-in it read, never a newer one.
  const where = surface === "desk" && action === "undoCheckIn"
    ? { id: assignment.id, eventId: ctx.eventId, checkedInAt: assignment.checkedInAt, checkedOutAt: null }
    : { id: assignment.id, eventId: ctx.eventId };
  if (action === "checkIn") {
    await prisma.crewShiftAssignment.updateMany({ where: { ...where, checkedInAt: null }, data: { checkedInAt: now } });
  } else if (action === "checkOut") {
    if (!assignment.checkedInAt) return fail("Check them in to the shift first.");
    // Never before the check-in (replicas' clocks can differ by a little); the CHECK constraint agrees.
    const checkedOutAt = now < assignment.checkedInAt ? assignment.checkedInAt : now;
    await prisma.crewShiftAssignment.updateMany({ where: { ...where, checkedInAt: assignment.checkedInAt, checkedOutAt: null }, data: { checkedOutAt } });
  } else if (action === "undoCheckIn") {
    await prisma.crewShiftAssignment.updateMany({ where, data: { checkedInAt: null, checkedOutAt: null } });
  } else {
    await prisma.crewShiftAssignment.updateMany({ where, data: { checkedOutAt: null } });
  }
  const after = await prisma.crewShiftAssignment.findUnique({ where: { id: assignment.id }, select: { checkedInAt: true, checkedOutAt: true } });
  return { ok: true, data: { name: assignment.crewMember.name, shiftTitle: assignment.shift.title, checkedInAt: after?.checkedInAt?.toISOString() ?? null, checkedOutAt: after?.checkedOutAt?.toISOString() ?? null } };
}

export const hoursOverrideSchema = z.object({ minutes: z.number().int().min(0).max(MAX_HOURS_OVERRIDE_MINUTES).nullable() }).strict();

export async function setHoursOverride(ctx: VolunteerContext, assignmentId: string, input: unknown): Promise<ShiftResult<{ name: string }>> {
  const parsed = hoursOverrideSchema.safeParse(input);
  if (!parsed.success) return fail("Enter hours between 0 and 24.");
  const assignment = await findAssignment(ctx, assignmentId);
  if (!assignment) return fail("Assignment not found.", "NOT_FOUND");
  if (!isActiveStatus(assignment.status)) return fail("This person is no longer on the shift.");
  await prisma.crewShiftAssignment.updateMany({ where: { id: assignment.id, eventId: ctx.eventId }, data: { hoursOverrideMinutes: parsed.data.minutes } });
  return { ok: true, data: { name: assignment.crewMember.name } };
}

/* ---------------------------------------------------------------------------
 * Shift schedule email
 * ------------------------------------------------------------------------- */

/**
 * "Send shift schedule": one email to every crew member with an active shift
 * that has not ended. Sent only when an organiser presses the button. Crew
 * whose schedule from an earlier press is still waiting in the outbox
 * (PENDING or PROCESSING) are skipped, so a double click or two coordinators
 * pressing at once never queue duplicates: the presses serialise on the
 * event row and each sees the other's messages.
 */
export async function sendShiftSchedules(ctx: VolunteerContext, now: Date = new Date()): Promise<ShiftResult<{ queued: number; skipped: number }>> {
  if (ctx.event.status === EventStatus.CANCELLED) return fail("This event is cancelled.");
  return prisma.$transaction(async (tx) => {
    // NO KEY UPDATE conflicts only with itself (and stronger locks), so it
    // serialises presses without blocking foreign-key checks on the event.
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.eventId} AND "organisationId" = ${ctx.organisationId} FOR NO KEY UPDATE`;
    const members = await tx.eventCrewMember.findMany({
      where: {
        eventId: ctx.eventId,
        event: { organisationId: ctx.organisationId },
        shiftAssignments: { some: { status: { not: CrewShiftAssignmentStatus.CANCELLED }, shift: { endsAt: { gt: now } } } },
      },
      take: MAX_CREW_MEMBERS,
      select: { id: true, email: true },
    });
    if (members.length === 0) return fail("No crew have upcoming shifts to send.");
    const waiting = await tx.$queryRaw<Array<{ crewMemberId: string }>>`
      SELECT DISTINCT "payload"->>'crewMemberId' AS "crewMemberId"
      FROM "OutboxMessage"
      WHERE "kind" = ${CREW_SHIFT_SCHEDULE_KIND}
        AND "status" IN ('PENDING'::"OutboxStatus", 'PROCESSING'::"OutboxStatus")
        AND "organisationId" = ${ctx.organisationId}
        AND "payload"->>'crewMemberId' = ANY(${members.map((member) => member.id)}::text[])`;
    const alreadyWaiting = new Set(waiting.map((row) => row.crewMemberId));
    const toSend = members.filter((member) => !alreadyWaiting.has(member.id));
    await enqueueCrewShiftSchedules(tx, ctx.organisationId, toSend.map((member) => ({ to: member.email, crewMemberId: member.id })));
    return { ok: true as const, data: { queued: toSend.length, skipped: members.length - toSend.length } };
  });
}

/* ---------------------------------------------------------------------------
 * Check-in desk: shift mode
 * ------------------------------------------------------------------------- */

export type DeskShift = { assignmentId: string; title: string; role: string; place: string; startsAt: string; endsAt: string; checkedInAt: string | null; checkedOutAt: string | null };

export type ShiftDeskResult = {
  crewMember: { id: string; name: string; role: string; foodPreference: string };
  /** `checked-in`: this scan checked them in; `on-shift`: already on a shift (offer check-out); `none`: nothing now. */
  outcome: "checked-in" | "on-shift" | "none";
  shift: DeskShift | null;
  /** With `none`: their next shift, if any. */
  next: DeskShift | null;
};

export const shiftDeskScanSchema = z
  .object({
    rawInput: z.string().max(2048).optional(),
    crewMemberId: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine((value) => Boolean(value.rawInput?.trim()) !== Boolean(value.crewMemberId), "Scan a crew ticket or choose a crew member.");

function toDeskShift(row: { id: string; checkedInAt: Date | null; checkedOutAt: Date | null; shift: { title: string; role: string; place: string; startsAt: Date; endsAt: Date } }): DeskShift {
  return {
    assignmentId: row.id,
    title: row.shift.title,
    role: row.shift.role,
    place: row.shift.place,
    startsAt: row.shift.startsAt.toISOString(),
    endsAt: row.shift.endsAt.toISOString(),
    checkedInAt: row.checkedInAt?.toISOString() ?? null,
    checkedOutAt: row.checkedOutAt?.toISOString() ?? null,
  };
}

/**
 * Scan a crew ticket (or pick a crew member) in shift mode: checks them in
 * to their current shift, or reports the shift they are on (to check out)
 * or their next one. A ticket that is not a crew ticket of this event is
 * refused without saying whose it is.
 */
export async function shiftDeskScan(ctx: VolunteerContext, input: unknown, now: Date = new Date()): Promise<ShiftResult<ShiftDeskResult>> {
  const parsed = shiftDeskScanSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Scan a crew ticket.");
  const memberSelect = { id: true, name: true, role: true, foodPreference: true } as const;
  let member: { id: string; name: string; role: string; foodPreference: string } | null = null;
  if (parsed.data.rawInput) {
    const token = parseCheckInPayload(parsed.data.rawInput);
    if (!token || !ticketTokenSchema.safeParse(token).success) return fail("Could not read a ticket code from that input.");
    // The crew ticket's check-in code, or the ticket token an older QR carries.
    const rsvp = await prisma.rSVP.findUnique({ where: scannedTicketWhere(token), select: { eventId: true, isCrew: true, crewMember: { select: memberSelect } } });
    if (!rsvp || rsvp.eventId !== ctx.eventId) return fail("No crew ticket for this event matches that code.");
    if (!rsvp.isCrew || !rsvp.crewMember) return fail("This is a guest ticket, not a crew ticket. Use Entry to check guests in.");
    member = rsvp.crewMember;
  } else {
    member = await prisma.eventCrewMember.findFirst({ where: { id: parsed.data.crewMemberId, eventId: ctx.eventId }, select: memberSelect });
    if (!member) return fail("Crew member not found.", "NOT_FOUND");
  }
  const rows = await prisma.crewShiftAssignment.findMany({
    where: { crewMemberId: member.id, eventId: ctx.eventId, status: { not: CrewShiftAssignmentStatus.CANCELLED } },
    select: { id: true, status: true, checkedInAt: true, checkedOutAt: true, shift: { select: { title: true, role: true, place: true, startsAt: true, endsAt: true } } },
    take: 200,
  });
  const target = resolveShiftScan(rows.map((row) => ({ ...row, startsAt: row.shift.startsAt, endsAt: row.shift.endsAt })), now);
  if (target.kind === "check-in") {
    await prisma.crewShiftAssignment.updateMany({ where: { id: target.assignment.id, eventId: ctx.eventId, checkedInAt: null }, data: { checkedInAt: now } });
    const fresh = await prisma.crewShiftAssignment.findUnique({ where: { id: target.assignment.id }, select: { id: true, checkedInAt: true, checkedOutAt: true, shift: { select: { title: true, role: true, place: true, startsAt: true, endsAt: true } } } });
    return { ok: true, data: { crewMember: member, outcome: "checked-in", shift: fresh ? toDeskShift(fresh) : null, next: null } };
  }
  if (target.kind === "on-shift") return { ok: true, data: { crewMember: member, outcome: "on-shift", shift: toDeskShift(target.assignment), next: null } };
  return { ok: true, data: { crewMember: member, outcome: "none", shift: null, next: target.next ? toDeskShift(target.next) : null } };
}

export type ShiftDeskLookupRow = { crewMemberId: string; name: string; role: string; current: DeskShift | null; state: "on-shift" | "due" | "none" };

/** Search the crew by name or email at the desk (at most 20). Shows what a scan would do, without doing it. */
export async function lookupCrewForShiftDesk(ctx: VolunteerContext, query: string, now: Date = new Date()): Promise<ShiftResult<{ rows: ShiftDeskLookupRow[] }>> {
  const q = query.trim();
  if (q.length < 2 || q.length > 120) return { ok: true, data: { rows: [] } };
  const pattern = escapeLikePattern(q);
  const members = await prisma.eventCrewMember.findMany({
    where: { eventId: ctx.eventId, OR: [{ name: { contains: pattern, mode: "insensitive" } }, { email: { contains: pattern, mode: "insensitive" } }] },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: 20,
    select: {
      id: true,
      name: true,
      role: true,
      shiftAssignments: {
        where: { status: { not: CrewShiftAssignmentStatus.CANCELLED } },
        take: 200,
        select: { id: true, status: true, checkedInAt: true, checkedOutAt: true, shift: { select: { title: true, role: true, place: true, startsAt: true, endsAt: true } } },
      },
    },
  });
  return {
    ok: true,
    data: {
      rows: members.map((member) => {
        const target = resolveShiftScan(member.shiftAssignments.map((row) => ({ ...row, startsAt: row.shift.startsAt, endsAt: row.shift.endsAt })), now);
        return {
          crewMemberId: member.id,
          name: member.name,
          role: member.role,
          current: target.kind === "none" ? (target.next ? toDeskShift(target.next) : null) : toDeskShift(target.assignment),
          state: target.kind === "on-shift" ? "on-shift" : target.kind === "check-in" ? "due" : "none",
        };
      }),
    },
  };
}

/* ---------------------------------------------------------------------------
 * Crew ticket: My shifts and sign-up
 * ------------------------------------------------------------------------- */

export type TicketShift = { id: string; title: string; role: string; place: string; description: string; startsAt: string; endsAt: string };
export type TicketMyShift = TicketShift & { status: "ASSIGNED" | "SIGNED_UP"; checkedInAt: string | null; checkedOutAt: string | null; canWithdraw: boolean };
export type TicketOpenShift = TicketShift & { placesLeft: number; clash: boolean };

export type TicketShifts = {
  timezone: string;
  myShifts: TicketMyShift[];
  /** Null when the organiser has not turned sign-up on (or the event is cancelled). */
  openShifts: TicketOpenShift[] | null;
};

const ticketShiftSelect = { id: true, title: true, role: true, place: true, description: true, startsAt: true, endsAt: true } as const;

function toTicketShift(shift: { id: string; title: string; role: string; place: string; description: string; startsAt: Date; endsAt: Date }): TicketShift {
  return { ...shift, startsAt: shift.startsAt.toISOString(), endsAt: shift.endsAt.toISOString() };
}

/**
 * What the crew ticket shows: the holder's own active shifts and, when the
 * organiser allows sign-up, the shifts that still need people. Only shift
 * details are shown, never who else is on a shift. Null for a guest ticket.
 */
export async function loadTicketShifts(rsvpId: string, now: Date = new Date()): Promise<TicketShifts | null> {
  const member = await prisma.eventCrewMember.findUnique({
    where: { rsvpId },
    select: {
      id: true,
      eventId: true,
      event: { select: { timezone: true, status: true, crewShiftSignupEnabled: true, endDateTime: true } },
      shiftAssignments: {
        where: { status: { not: CrewShiftAssignmentStatus.CANCELLED } },
        orderBy: [{ shift: { startsAt: "asc" } }, { id: "asc" }],
        take: 200,
        select: { status: true, checkedInAt: true, checkedOutAt: true, shift: { select: ticketShiftSelect } },
      },
    },
  });
  if (!member) return null;
  const myShifts: TicketMyShift[] = member.shiftAssignments.map((row) => ({
    ...toTicketShift(row.shift),
    status: row.status === CrewShiftAssignmentStatus.SIGNED_UP ? "SIGNED_UP" : "ASSIGNED",
    checkedInAt: row.checkedInAt?.toISOString() ?? null,
    checkedOutAt: row.checkedOutAt?.toISOString() ?? null,
    // The same rules as withdrawFromShift (sign-up being off does not stop a withdrawal).
    canWithdraw: row.status === CrewShiftAssignmentStatus.SIGNED_UP && member.event.status !== EventStatus.CANCELLED && shiftOpenForCrew(row.shift, now) && !row.checkedInAt,
  }));
  let openShifts: TicketOpenShift[] | null = null;
  if (member.event.crewShiftSignupEnabled && member.event.status !== EventStatus.CANCELLED) {
    // Shifts an organiser took this person off are never offered again.
    const removed = await prisma.crewShiftAssignment.findMany({ where: { crewMemberId: member.id, removedByOrganiserAt: { not: null } }, take: MAX_SHIFTS_PER_EVENT, select: { shiftId: true } });
    const mine = new Set([...member.shiftAssignments.map((row) => row.shift.id), ...removed.map((row) => row.shiftId)]);
    const candidates = await prisma.crewShift.findMany({
      where: { eventId: member.eventId, startsAt: { gt: now }, id: { notIn: [...mine] } },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      take: MAX_SHIFTS_PER_EVENT,
      select: { ...ticketShiftSelect, peopleNeeded: true, _count: { select: { assignments: { where: { status: { not: CrewShiftAssignmentStatus.CANCELLED } } } } } },
    });
    openShifts = candidates
      .filter((shift) => shift._count.assignments < shift.peopleNeeded)
      .map((shift) => ({
        ...toTicketShift(shift),
        placesLeft: shift.peopleNeeded - shift._count.assignments,
        clash: member.shiftAssignments.some((row) => shiftsOverlap(row.shift, shift)),
      }));
  }
  return { timezone: member.event.timezone, myShifts, openShifts };
}

type TicketCrew = { rsvpId: string; crewMemberId: string; eventId: string; organisationId: string; orgSlug: string; eventSlug: string };

/**
 * The crew member a ticket token belongs to, or why it can't act. Signing up
 * needs the organiser's sign-up switch; withdrawing does not.
 */
async function resolveTicketCrew(ticketToken: unknown, viewerUserId: string | null, options: { requireSignup: boolean }): Promise<ShiftResult<TicketCrew>> {
  const parsed = ticketTokenSchema.safeParse(ticketToken);
  if (!parsed.success) return fail(TICKET_NOT_FOUND, "NOT_FOUND");
  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken: parsed.data },
    select: {
      id: true,
      userId: true,
      isCrew: true,
      status: true,
      crewMember: { select: { id: true } },
      event: { select: { id: true, slug: true, status: true, organisationId: true, crewShiftSignupEnabled: true, organisation: { select: { slug: true } } } },
    },
  });
  if (!rsvp?.event || !rsvp.isCrew || !rsvp.crewMember || rsvp.status !== RsvpStatus.CONFIRMED) return fail(TICKET_NOT_FOUND, "NOT_FOUND");
  if (rsvp.userId && rsvp.userId !== viewerUserId) return fail(SIGN_IN_FIRST, "FORBIDDEN");
  if (rsvp.event.status === EventStatus.CANCELLED) return fail("This event is cancelled.");
  if (options.requireSignup && !rsvp.event.crewShiftSignupEnabled) return fail("The organisers have not opened shift sign-up. Ask them to change your shifts.");
  return {
    ok: true,
    data: { rsvpId: rsvp.id, crewMemberId: rsvp.crewMember.id, eventId: rsvp.event.id, organisationId: rsvp.event.organisationId, orgSlug: rsvp.event.organisation.slug, eventSlug: rsvp.event.slug },
  };
}

/**
 * A crew member signs up for an open shift from their crew ticket. Refused
 * once the shift has started, when it has all the people it needs, or when
 * it overlaps one of their own shifts. The crew member row is locked first
 * (NO KEY UPDATE, so it never blocks an organiser assigning them), then the
 * shift: two sign-ups by the same person, or for the last place, serialise.
 */
export async function signUpForShift(ticketToken: unknown, viewerUserId: string | null, shiftId: unknown, now: Date = new Date()): Promise<ShiftResult<{ shiftTitle: string; crew: TicketCrew }>> {
  const crew = await resolveTicketCrew(ticketToken, viewerUserId, { requireSignup: true });
  if (!crew.ok) return crew;
  if (typeof shiftId !== "string" || !shiftId || shiftId.length > 128) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "EventCrewMember" WHERE "id" = ${crew.data.crewMemberId} FOR NO KEY UPDATE`;
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "CrewShift" WHERE "id" = ${shiftId} AND "eventId" = ${crew.data.eventId} FOR UPDATE`;
    if (rows.length === 0) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
    const shift = await tx.crewShift.findUnique({ where: { id: shiftId }, select: { id: true, title: true, startsAt: true, endsAt: true, peopleNeeded: true } });
    if (!shift) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
    if (!shiftOpenForCrew(shift, now)) return fail("This shift has already started.");
    const existing = await tx.crewShiftAssignment.findUnique({ where: { shiftId_crewMemberId: { shiftId: shift.id, crewMemberId: crew.data.crewMemberId } }, select: { id: true, status: true, removedByOrganiserAt: true } });
    if (existing && isActiveStatus(existing.status)) return { ok: true as const, data: { shiftTitle: shift.title, crew: crew.data } };
    if (existing?.removedByOrganiserAt) return fail(REMOVED_BY_ORGANISER);
    const taken = await tx.crewShiftAssignment.count({ where: { shiftId: shift.id, status: { not: CrewShiftAssignmentStatus.CANCELLED } } });
    if (taken >= shift.peopleNeeded) return fail("This shift has all the people it needs.");
    const mine = await tx.crewShiftAssignment.findMany({
      where: { crewMemberId: crew.data.crewMemberId, status: { not: CrewShiftAssignmentStatus.CANCELLED } },
      select: { shift: { select: { startsAt: true, endsAt: true } } },
    });
    if (mine.some((row) => shiftsOverlap(row.shift, shift))) return fail("This shift overlaps one of your shifts.");
    if (existing) {
      await tx.crewShiftAssignment.update({ where: { id: existing.id }, data: { status: CrewShiftAssignmentStatus.SIGNED_UP, checkedInAt: null, checkedOutAt: null, hoursOverrideMinutes: null } });
    } else {
      await tx.crewShiftAssignment.create({ data: { eventId: crew.data.eventId, shiftId: shift.id, crewMemberId: crew.data.crewMemberId, status: CrewShiftAssignmentStatus.SIGNED_UP } });
    }
    return { ok: true as const, data: { shiftTitle: shift.title, crew: crew.data } };
  });
}

/** Withdraw from a shift the crew member signed up for themselves, before it starts. Organiser assignments stay. */
export async function withdrawFromShift(ticketToken: unknown, viewerUserId: string | null, shiftId: unknown, now: Date = new Date()): Promise<ShiftResult<{ shiftTitle: string; crew: TicketCrew }>> {
  const crew = await resolveTicketCrew(ticketToken, viewerUserId, { requireSignup: false });
  if (!crew.ok) return crew;
  if (typeof shiftId !== "string" || !shiftId || shiftId.length > 128) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
  const assignment = await prisma.crewShiftAssignment.findFirst({
    where: { shiftId, crewMemberId: crew.data.crewMemberId, eventId: crew.data.eventId },
    select: { id: true, status: true, checkedInAt: true, shift: { select: { title: true, startsAt: true } } },
  });
  if (!assignment || !isActiveStatus(assignment.status)) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
  if (assignment.status !== CrewShiftAssignmentStatus.SIGNED_UP) return fail("The organisers put you on this shift. Ask them if you can't make it.");
  if (!shiftOpenForCrew(assignment.shift, now) || assignment.checkedInAt) return fail("This shift has already started.");
  const updated = await prisma.crewShiftAssignment.updateMany({
    where: { id: assignment.id, status: CrewShiftAssignmentStatus.SIGNED_UP, checkedInAt: null },
    data: { status: CrewShiftAssignmentStatus.CANCELLED },
  });
  if (updated.count !== 1) return fail(SHIFT_NOT_FOUND, "NOT_FOUND");
  return { ok: true, data: { shiftTitle: assignment.shift.title, crew: crew.data } };
}

/** Whether an event has any shifts (the desk shows its Crew shifts tab only then). */
export async function eventHasShifts(eventId: string): Promise<boolean> {
  return (await prisma.crewShift.count({ where: { eventId }, take: 1 })) > 0;
}
