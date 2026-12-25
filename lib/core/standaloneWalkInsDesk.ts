import "server-only";

import { EventPermission } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { canAccessEvent } from "@/lib/eventAccess";
import { isUserRateLimited } from "@/lib/actionRateLimit";
import { checkInDayInputSchema } from "@/lib/validators";
import { deskCheckInDay } from "@/lib/checkInDayState";
import { isFutureCheckInDay, FUTURE_CHECK_IN_DAY, type CheckInDay } from "@/lib/checkInDays";
import { getCheckInDetails, getRegistrationDetails } from "@/lib/checkInDetails";
import type { ActionResult } from "@/app/actions/org";
import type { CheckInResultData } from "@/lib/core/checkin";
import { addStandaloneWalkIn, loadWalkInForm, walkInEventSelect, walkInPersonSchema, walkInRefusalMessage, WALK_IN_NOT_TAKEN, type WalkInForm } from "@/lib/core/standaloneWalkIns";

/**
 * Add walk-in for the signed-in desk and the mobile app (docs/FEATURES.md,
 * "On-the-spot registration"): a member or co-organiser with the CHECK_IN
 * grant on the event (or an organisation permission covering it), resolved
 * from the organisation slug, rate limited per operator. The admission
 * itself is `addStandaloneWalkIn` (lib/core/standaloneWalkIns.ts), shared
 * with the PIN door station.
 */

export const addWalkInInputSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    person: walkInPersonSchema,
    /** Add them although the event is full (registration managers only; audited). */
    overrideCapacity: z.boolean().optional(),
    day: checkInDayInputSchema,
  })
  .strict();

const walkInFormInputSchema = z.object({ organisationSlug: z.string().trim().min(1).max(120), eventId: z.string().trim().min(1).max(128) }).strict();

/** A desk user with the CHECK_IN grant (or an organisation permission covering it) on this event. */
async function deskContext(actorUserId: string | null, organisationSlug: string, eventId: string) {
  if (!actorUserId) return { ok: false as const, error: "You must be signed in." };
  // Per operator, not per venue IP: every desk shares the venue network.
  if (await isUserRateLimited("checkinUser", actorUserId)) return { ok: false as const, error: "Too many check-in requests. Please try again shortly." };
  const org = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true, slug: true } });
  if (!org) return { ok: false as const, error: "Organisation not found." };
  if (!(await canAccessEvent({ userId: actorUserId, organisationId: org.id, eventId, permission: EventPermission.CHECK_IN }))) {
    return { ok: false as const, error: "You do not have permission to operate check-in." };
  }
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId: org.id }, select: { ...walkInEventSelect, timezone: true, dailyCheckIn: true, checkInDayStartMinute: true } });
  if (!event) return { ok: false as const, error: "Event not found." };
  return { ok: true as const, org, event, actorUserId };
}

export async function loadWalkInFormForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<WalkInForm>> {
  const parsed = walkInFormInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input." };
  const ctx = await deskContext(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  const form = await loadWalkInForm(ctx.event, { kind: "desk", userId: ctx.actorUserId });
  return form ? { ok: true, data: form } : { ok: false, error: WALK_IN_NOT_TAKEN };
}

export type AddedWalkIn = { result: CheckInResultData; placesTaken: number; capacity: number | null; overridden: boolean; emailed: boolean };

/**
 * The desk result for a walk-in this request added. Its ticket code goes to
 * the signed-in desk for the badge (the web print flow); the mobile DTO
 * never carries it.
 */
async function addedWalkInResult(rsvpId: string, checkedInAt: Date, day: CheckInDay | null): Promise<CheckInResultData | null> {
  const rsvp = await prisma.rSVP.findUnique({ where: { id: rsvpId }, select: { id: true, guestName: true, guestEmail: true, status: true, checkInToken: true, checkedInAt: true, answers: { include: { field: { select: { key: true, label: true } } } } } });
  if (!rsvp) return null;
  return {
    rsvpId: rsvp.id,
    displayName: rsvp.guestName ?? "Walk-in",
    email: rsvp.guestEmail,
    status: rsvp.status,
    alreadyCheckedIn: false,
    checkedInAt: checkedInAt.toISOString(),
    checkInQrToken: rsvp.checkInToken,
    checkInDetails: getCheckInDetails(rsvp.answers),
    registrationDetails: getRegistrationDetails(rsvp.answers),
    teamName: null,
    isCrew: false,
    attendance: null,
    ...(day ? { checkInDay: day, firstCheckedInAt: rsvp.checkedInAt?.toISOString() ?? checkedInAt.toISOString() } : {}),
  };
}

/** Add walk-in for the signed-in desk (`source: "online"`) and the mobile app (`"mobile-manual"`). */
export async function addWalkInForUser(actorUserId: string | null, input: unknown, options: { source?: "online" | "mobile-manual" } = {}): Promise<ActionResult<AddedWalkIn>> {
  const parsed = addWalkInInputSchema.safeParse(input);
  if (!parsed.success) {
    const message = parsed.error.issues.find((issue) => issue.path[0] === "person" && typeof issue.message === "string" && /^(Enter|Keep)/.test(issue.message))?.message;
    return { ok: false, error: message ?? "Invalid input." };
  }
  const ctx = await deskContext(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  if (resolvedDay.day && isFutureCheckInDay(ctx.event, resolvedDay.day.date)) return { ok: false, error: FUTURE_CHECK_IN_DAY };
  const outcome = await addStandaloneWalkIn(ctx.event.id, { kind: "desk", userId: ctx.actorUserId }, parsed.data.person, {
    overrideCapacity: Boolean(parsed.data.overrideCapacity),
    day: resolvedDay.day?.date ?? null,
    source: options.source ?? "online",
  });
  if (outcome.state !== "added") {
    const refusal = walkInRefusalMessage(outcome);
    return { ok: false, error: refusal.error, ...(refusal.code ? { code: refusal.code } : {}) };
  }
  const result = await addedWalkInResult(outcome.rsvpId, outcome.checkedInAt, resolvedDay.day);
  if (!result) return { ok: false, error: "RSVP not found." };
  return { ok: true, data: { result, placesTaken: outcome.placesTaken, capacity: outcome.capacity, overridden: outcome.overridden, emailed: outcome.emailed } };
}
