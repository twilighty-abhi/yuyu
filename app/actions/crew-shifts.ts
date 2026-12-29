"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited, isUserRateLimited } from "@/lib/actionRateLimit";
import { checkRateLimitById } from "@/lib/rateLimit";
import { startOutboxWorker } from "@/lib/outboxWorker";
import {
  SHIFT_ATTENDANCE_ACTIONS,
  assignCrewToShift,
  createShift,
  deleteShift,
  lookupCrewForShiftDesk,
  removeAssignment,
  resolveVolunteerEvent,
  sendShiftSchedules,
  setHoursOverride,
  setShiftAttendance,
  setShiftSignupEnabled,
  shiftDeskScan,
  signUpForShift,
  updateShift,
  withdrawFromShift,
  type ShiftAttendanceAction,
  type ShiftDeskLookupRow,
  type ShiftDeskResult,
  type VolunteerContext,
} from "@/lib/core/crewShifts";
import type { ActionResult } from "./org";

/*
 * Volunteer shifts (Guests → Shifts, the check-in desk's shift mode and the
 * crew ticket's My shifts; docs/VOLUNTEER_SHIFTS.md). The rules live in
 * lib/core/crewShifts.ts; these wrappers authenticate, rate limit, audit and
 * revalidate. Audit records carry ids and counts only, never names, emails
 * or ticket tokens.
 */

const targetSchema = z.object({ organisationSlug: z.string().min(1).max(128), eventId: z.string().min(1).max(128) });
const idSchema = z.string().min(1).max(128);

type Need = "manage" | "desk";

async function gate<S extends z.ZodTypeAny>(input: unknown, schema: S, need: Need): Promise<{ ok: true; ctx: VolunteerContext; data: z.infer<S> } | { ok: false; error: string }> {
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "You must be signed in." };
  // Board edits share the dashboard budget; desk scans are per operator (gate devices share the venue IP).
  if (need === "desk" ? await isUserRateLimited("checkinUser", userId) : await isActionRateLimited("action", userId)) {
    return { ok: false, error: need === "desk" ? "Too many check-in requests. Please try again shortly." : "Too many changes. Please try again shortly." };
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input." };
  const target = parsed.data as z.infer<typeof targetSchema>;
  const resolved = await resolveVolunteerEvent(userId, target.organisationSlug, target.eventId, need);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  return { ok: true, ctx: resolved.data, data: parsed.data };
}

function revalidateBoard(ctx: VolunteerContext) {
  revalidatePath(`/dashboard/${ctx.orgSlug}/event/${ctx.eventId}`);
  revalidatePath(`/dashboard/${ctx.orgSlug}/event/${ctx.eventId}/check-in`);
}

async function audit(ctx: VolunteerContext, action: string, target: { type: string; id: string }, metadata?: Record<string, string | number | boolean | null>) {
  await recordAuditEvent({ action, actorUserId: ctx.userId, organisationId: ctx.organisationId, targetType: target.type, targetId: target.id, ...(metadata ? { metadata } : {}) });
}

export async function createCrewShift(input: unknown): Promise<ActionResult<{ id: string }>> {
  const g = await gate(input, targetSchema.extend({ shift: z.unknown() }), "manage");
  if (!g.ok) return g;
  const result = await createShift(g.ctx, g.data.shift);
  if (!result.ok) return { ok: false, error: result.error };
  await audit(g.ctx, "EVENT_CREW_SHIFT_CREATED", { type: "CrewShift", id: result.data.id });
  revalidateBoard(g.ctx);
  return { ok: true, data: result.data };
}

export async function updateCrewShift(input: unknown): Promise<ActionResult<{ notified: number }>> {
  const g = await gate(input, targetSchema.extend({ shiftId: idSchema, shift: z.unknown(), notify: z.boolean().default(false) }), "manage");
  if (!g.ok) return g;
  // Notifying the crew queues emails: it uses the shift email budget as well.
  if (g.data.notify && (await isActionRateLimited("crewShiftEmail", g.ctx.userId))) return { ok: false, error: "Too many shift emails. Save without emailing the crew, or try again later." };
  const result = await updateShift(g.ctx, g.data.shiftId, g.data.shift, g.data.notify);
  if (!result.ok) return { ok: false, error: result.error };
  await audit(g.ctx, "EVENT_CREW_SHIFT_UPDATED", { type: "CrewShift", id: g.data.shiftId }, { changes: result.data.changes.join(",") || "none", notified: result.data.notified });
  if (result.data.notified > 0) startOutboxWorker();
  revalidateBoard(g.ctx);
  return { ok: true, data: { notified: result.data.notified } };
}

export async function deleteCrewShift(input: unknown): Promise<ActionResult> {
  const g = await gate(input, targetSchema.extend({ shiftId: idSchema }), "manage");
  if (!g.ok) return g;
  const result = await deleteShift(g.ctx, g.data.shiftId);
  if (!result.ok) return { ok: false, error: result.error };
  await audit(g.ctx, "EVENT_CREW_SHIFT_DELETED", { type: "CrewShift", id: g.data.shiftId });
  revalidateBoard(g.ctx);
  return { ok: true };
}

export async function assignCrewShift(input: unknown): Promise<ActionResult<{ added: number; clashes: string[] }>> {
  const g = await gate(input, targetSchema.extend({ shiftId: idSchema, crewMemberIds: z.unknown() }), "manage");
  if (!g.ok) return g;
  const result = await assignCrewToShift(g.ctx, g.data.shiftId, { crewMemberIds: g.data.crewMemberIds });
  if (!result.ok) return { ok: false, error: result.error };
  if (result.data.added > 0) {
    await audit(g.ctx, "EVENT_CREW_SHIFT_ASSIGNED", { type: "CrewShift", id: g.data.shiftId }, { added: result.data.added, clashes: result.data.clashes.length });
    revalidateBoard(g.ctx);
  }
  return { ok: true, data: result.data };
}

export async function removeCrewShiftAssignment(input: unknown): Promise<ActionResult> {
  const g = await gate(input, targetSchema.extend({ assignmentId: idSchema }), "manage");
  if (!g.ok) return g;
  const result = await removeAssignment(g.ctx, g.data.assignmentId);
  if (!result.ok) return { ok: false, error: result.error };
  await audit(g.ctx, "EVENT_CREW_SHIFT_UNASSIGNED", { type: "CrewShiftAssignment", id: g.data.assignmentId });
  revalidateBoard(g.ctx);
  return { ok: true };
}

const AUDIT_FOR_ATTENDANCE: Record<ShiftAttendanceAction, string> = {
  checkIn: "EVENT_CREW_SHIFT_CHECKED_IN",
  checkOut: "EVENT_CREW_SHIFT_CHECKED_OUT",
  undoCheckIn: "EVENT_CREW_SHIFT_CHECK_IN_UNDONE",
  undoCheckOut: "EVENT_CREW_SHIFT_CHECK_OUT_UNDONE",
};

/**
 * Check in, check out or undo either. `surface: "board"` needs
 * MANAGE_VOLUNTEERS; `surface: "desk"` needs CHECK_IN (the desk's rule) and
 * reaches only a shift happening now, and the undo of a check-in it just
 * made (`deskMayChangeShiftAttendance`, lib/crewShifts.ts).
 */
export async function setCrewShiftAttendance(input: unknown): Promise<ActionResult<{ checkedInAt: string | null; checkedOutAt: string | null }>> {
  const schema = targetSchema.extend({ assignmentId: idSchema, action: z.enum(SHIFT_ATTENDANCE_ACTIONS), surface: z.enum(["board", "desk"]).default("board") });
  const surface = (typeof input === "object" && input && (input as { surface?: unknown }).surface === "desk") ? "desk" : "manage";
  const g = await gate(input, schema, surface);
  if (!g.ok) return g;
  const result = await setShiftAttendance(g.ctx, g.data.assignmentId, g.data.action, new Date(), surface === "desk" ? "desk" : "board");
  if (!result.ok) return { ok: false, error: result.error };
  await audit(g.ctx, AUDIT_FOR_ATTENDANCE[g.data.action as ShiftAttendanceAction], { type: "CrewShiftAssignment", id: g.data.assignmentId }, { surface: g.data.surface });
  revalidateBoard(g.ctx);
  return { ok: true, data: { checkedInAt: result.data.checkedInAt, checkedOutAt: result.data.checkedOutAt } };
}

export async function setCrewShiftHours(input: unknown): Promise<ActionResult> {
  const g = await gate(input, targetSchema.extend({ assignmentId: idSchema, minutes: z.number().int().nullable() }), "manage");
  if (!g.ok) return g;
  const result = await setHoursOverride(g.ctx, g.data.assignmentId, { minutes: g.data.minutes });
  if (!result.ok) return { ok: false, error: result.error };
  await audit(g.ctx, "EVENT_CREW_SHIFT_HOURS_SET", { type: "CrewShiftAssignment", id: g.data.assignmentId }, { minutes: g.data.minutes });
  revalidateBoard(g.ctx);
  return { ok: true };
}

export async function setCrewShiftSignup(input: unknown): Promise<ActionResult> {
  const g = await gate(input, targetSchema.extend({ enabled: z.boolean() }), "manage");
  if (!g.ok) return g;
  const result = await setShiftSignupEnabled(g.ctx, g.data.enabled);
  if (!result.ok) return { ok: false, error: result.error };
  await audit(g.ctx, "EVENT_CREW_SHIFT_SIGNUP_CHANGED", { type: "Event", id: g.ctx.eventId }, { enabled: g.data.enabled });
  revalidateBoard(g.ctx);
  return { ok: true };
}

/** "Send shift schedule": one email per crew member with upcoming shifts. */
export async function sendCrewShiftSchedule(input: unknown): Promise<ActionResult<{ queued: number; skipped: number }>> {
  const g = await gate(input, targetSchema, "manage");
  if (!g.ok) return g;
  if (await isActionRateLimited("crewShiftEmail", g.ctx.userId)) return { ok: false, error: "Too many shift emails. Please try again later." };
  // Per event too, whoever presses: several coordinators share one budget.
  if (!(await checkRateLimitById("crewShiftScheduleEvent", `event:${g.ctx.eventId}`))) return { ok: false, error: "This event's shift schedule was sent several times in the last hour. Please try again later." };
  const result = await sendShiftSchedules(g.ctx);
  if (!result.ok) return { ok: false, error: result.error };
  await audit(g.ctx, "EVENT_CREW_SHIFT_SCHEDULE_SENT", { type: "Event", id: g.ctx.eventId }, { recipients: result.data.queued, skipped: result.data.skipped });
  startOutboxWorker();
  return { ok: true, data: result.data };
}

/* ---------- Check-in desk: shift mode (CHECK_IN) ---------- */

export async function scanCrewShift(input: unknown): Promise<ActionResult<ShiftDeskResult>> {
  const g = await gate(input, targetSchema.extend({ rawInput: z.string().max(2048).optional(), crewMemberId: idSchema.optional() }), "desk");
  if (!g.ok) return g;
  const result = await shiftDeskScan(g.ctx, { rawInput: g.data.rawInput, crewMemberId: g.data.crewMemberId });
  if (!result.ok) return { ok: false, error: result.error };
  if (result.data.outcome === "checked-in" && result.data.shift) {
    await audit(g.ctx, "EVENT_CREW_SHIFT_CHECKED_IN", { type: "CrewShiftAssignment", id: result.data.shift.assignmentId }, { surface: "desk" });
    revalidateBoard(g.ctx);
  }
  return { ok: true, data: result.data };
}

export async function lookupCrewShiftDesk(input: unknown): Promise<ActionResult<{ rows: ShiftDeskLookupRow[] }>> {
  const g = await gate(input, targetSchema.extend({ query: z.string().max(200) }), "desk");
  if (!g.ok) return g;
  const result = await lookupCrewForShiftDesk(g.ctx, g.data.query);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, data: result.data };
}

/* ---------- Crew ticket: sign up and withdraw (the ticket token is the capability) ---------- */

const TOO_MANY = "Too many changes. Please try again shortly.";

async function ticketAction(kind: "signup" | "withdraw", input: unknown): Promise<ActionResult<{ shiftTitle: string }>> {
  const parsed = z.object({ ticketToken: z.string().max(256), shiftId: idSchema }).safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input." };
  // Keyed by the client address and by this ticket.
  if (await isActionRateLimited("action", `ticket-shifts:${parsed.data.ticketToken}`)) return { ok: false, error: TOO_MANY };
  const session = await auth();
  const viewer = session?.user?.id ?? null;
  const result = kind === "signup"
    ? await signUpForShift(parsed.data.ticketToken, viewer, parsed.data.shiftId)
    : await withdrawFromShift(parsed.data.ticketToken, viewer, parsed.data.shiftId);
  if (!result.ok) return { ok: false, error: result.error };
  const { crew } = result.data;
  await recordAuditEvent({
    action: kind === "signup" ? "EVENT_CREW_SHIFT_SIGNED_UP" : "EVENT_CREW_SHIFT_WITHDRAWN",
    actorUserId: viewer,
    organisationId: crew.organisationId,
    targetType: "CrewShift",
    targetId: parsed.data.shiftId,
  });
  revalidatePath(`/dashboard/${crew.orgSlug}/event/${crew.eventId}`);
  return { ok: true, data: { shiftTitle: result.data.shiftTitle } };
}

export async function signUpForCrewShift(input: unknown): Promise<ActionResult<{ shiftTitle: string }>> {
  return ticketAction("signup", input);
}

export async function withdrawFromCrewShift(input: unknown): Promise<ActionResult<{ shiftTitle: string }>> {
  return ticketAction("withdraw", input);
}
