import "server-only";

import { createHash } from "node:crypto";

import { revalidatePath } from "next/cache";
import { gateCheckInForStatus, OFFLINE_SYNC_RATE_LIMITED, parseCheckInPayload } from "@/lib/checkIn";
import { prisma } from "@/lib/db";
import { EventPermission, Prisma, type AttendanceResponse, type RsvpStatus } from "@prisma/client";
import { attendanceStateOf, type AttendanceState } from "@/lib/attendanceCheck";
import { canAccessEvent } from "@/lib/eventAccess";
import {
  attendeeLookupSchema,
  checkInByRsvpIdSchema,
  checkInByTokenSchema,
  offlineCheckInRosterSchema,
  syncOfflineCheckInsSchema,
  undoCheckInSchema,
} from "@/lib/validators";
import type { ActionResult } from "@/app/actions/org";
import { flattenZodErrors } from "@/app/actions/utils";
import { chargeUserRateLimit, isUserRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { forSignedInUser, isActorRateLimited, missingScope, resolveActorOrganisation, type CoreActor } from "@/lib/core/actor";
import { CHECK_IN_SETTINGS_CHANGED, CheckInSettingsChangedError, commitCheckInProjection, commitUndoCheckInProjectionDetailed } from "@/lib/checkInMutations";
import { admitWalkIn, previewWalkIn, WALK_IN_CLOSED, type WalkInPreview } from "@/lib/core/walkInEntry";
import { allowsWalkIns, walkInFullMessage } from "@/lib/walkInRules";
import { FUTURE_CHECK_IN_DAY, checkInDayForInstant, checkInDayFromDbDate, checkInDayToDbDate, currentCheckInDay, eventCheckInDays, isCheckInDayDate, isFutureCheckInDay, type CheckInDay } from "@/lib/checkInDays";
import { badgeQrValue, NOT_REGISTERED_MESSAGE, resolvePassScanCode, scannedTicketWhere } from "@/lib/core/passScan";
import { isPassScanCodeShape } from "@/lib/passPaths";
import { mainEntryNoteFields } from "@/lib/core/mainEntryNote";
import { offlineBookingKey } from "@/lib/offlineBookingKey";
import { z } from "@/lib/zod";
import { listRecentCheckIns, recentCheckInsCursorSchema, type RecentCheckInsPage } from "@/lib/checkInRecent";
import { dayCheckInTime, dayCheckInTimes, deskCheckInDay } from "@/lib/checkInDayState";
import { checkInDayInputSchema } from "@/lib/validators";
import {
  getCheckInDetails,
  getRegistrationDetails,
  type CheckInDetail,
  type RegistrationDetail,
} from "@/lib/checkInDetails";

export type CheckInResultData = {
  rsvpId: string;
  displayName: string;
  email: string | null;
  status: string;
  alreadyCheckedIn: boolean;
  checkedInAt: string | null;
  /**
   * The QR value for the active, authorised badge print flow: the
   * registration's check-in code or its pass code (`badgeQrValue`), never
   * the ticket token. Never persist or audit it. Null from the PIN venue
   * station for a guest it did not scan (found by search), and for a machine
   * API client.
   */
  checkInQrToken: string | null;
  checkInDetails: CheckInDetail[];
  registrationDetails: RegistrationDetail[];
  /** TEAM events: the attendee's team name, shown at the desk, on badges and in the mobile `CheckInResult.teamName`. */
  teamName?: string | null;
  /** An event crew ticket (docs/CREW.md): shown as a Crew badge at the desk. */
  isCrew?: boolean;
  /** Attendance confirmation reply, shown as a badge at the desk; null when the guest was never asked. Web desk only. */
  attendance?: AttendanceState | null;
  /**
   * Events with per-day check-in (docs/DAILY_CHECK_IN.md) only: the day this
   * result is about. `alreadyCheckedIn` and `checkedInAt` then describe that
   * day. Absent for other events, whose payloads are unchanged.
   */
  checkInDay?: CheckInDay | null;
  /** Per-day events only: the first entry on any day (`RSVP.checkedInAt`), or null. */
  firstCheckedInAt?: string | null;
  /**
   * Event-group passes (docs/EVENT_GROUPS.md, "Check in a whole booking"):
   * the other people in this person's booking who are registered for this
   * event, with their check-in state for the same day. Web desk only; absent
   * for ordinary registrations. No tokens, emails or answers.
   */
  bookingCompanions?: BookingCompanion[];
  /**
   * Event-group activities only (docs/EVENT_GROUPS.md, "Main-entry note"):
   * present and true when a main entry of the group runs today and this pass
   * has no check-in there today. Informational; it never blocks entry.
   */
  notAtMainEntryToday?: true;
};

/** Adds the main-entry note to a successful desk result. */
async function withMainEntryNote<T extends CheckInResultData>(
  result: ActionResult<T>,
  event: Parameters<typeof mainEntryNoteFields>[0],
  passId: string | null,
): Promise<ActionResult<T>> {
  if (!result.ok || !result.data) return result;
  return { ...result, data: { ...result.data, ...(await mainEntryNoteFields(event, passId)) } };
}

export type BookingCompanion = { rsvpId: string; displayName: string; status: RsvpStatus; alreadyCheckedIn: boolean };

/**
 * The others in a pass registration's booking registered for the same event,
 * in booking order, with whether each has checked in (on `day` for per-day
 * events). Empty for ordinary registrations.
 */
export async function loadBookingCompanions(eventId: string, rsvp: { id: string; pass?: { bookingId: string } | null }, day: CheckInDay | null): Promise<BookingCompanion[]> {
  if (!rsvp.pass) return [];
  const rows = await prisma.rSVP.findMany({
    where: { eventId, id: { not: rsvp.id }, pass: { bookingId: rsvp.pass.bookingId } },
    select: { id: true, guestName: true, status: true, checkedInAt: true, pass: { select: { name: true, sortOrder: true } } },
  });
  rows.sort((a, b) => (a.pass?.sortOrder ?? 0) - (b.pass?.sortOrder ?? 0));
  const dayTimes = day ? await dayCheckInTimes(eventId, rows.map((row) => row.id), day.date) : null;
  return rows.map((row) => ({
    rsvpId: row.id,
    displayName: row.pass?.name ?? row.guestName ?? "Guest",
    status: row.status,
    alreadyCheckedIn: dayTimes ? dayTimes.has(row.id) : Boolean(row.checkedInAt),
  }));
}

/** Day fields for a per-day event's desk result; nothing for other events. */
function dayFields(day: CheckInDay | null, firstCheckedInAt: Date | null): Pick<CheckInResultData, "checkInDay" | "firstCheckedInAt"> {
  return day ? { checkInDay: day, firstCheckedInAt: firstCheckedInAt?.toISOString() ?? null } : {};
}

/** The desk's attendance badge: only for guests who were asked (the note stays in Guests · People). */
function deskAttendanceState(check: { response: AttendanceResponse | null } | null | undefined): AttendanceState | null {
  return check ? attendanceStateOf(check) : null;
}

/** Where a check-in came from; recorded in the immutable check-in history. */
export type CheckInCoreOptions = { source?: "online" | "mobile-scan" | "mobile-manual" };

export type CheckInPreviewData = CheckInResultData & {
  gate: { ok: true } | { ok: false; reason: string; needsForce: boolean; blocked?: boolean };
  /**
   * A waitlisted pass registration at an event that takes walk-ins: the desk
   * can confirm and check them in (admitWalkInForUser) instead of overriding
   * the waitlist. Web desk only; the mobile DTO leaves it out.
   */
  walkInPromotion?: WalkInPreview;
};

function revalidateAfterCheckIn(
  orgSlug: string,
  rsvp: {
    eventId: string | null;
    event: { slug: string } | null;
    eventInstanceId: string | null;
  },
) {
  if (rsvp.eventId && rsvp.event) {
    revalidatePath(`/dashboard/${orgSlug}/event/${rsvp.eventId}`);
    revalidatePath(`/dashboard/${orgSlug}/event/${rsvp.eventId}/check-in`);
    revalidatePath(`/${orgSlug}/${rsvp.event.slug}`);
  }
  if (rsvp.eventInstanceId) {
    revalidatePath(`/${orgSlug}/i/${rsvp.eventInstanceId}`);
  }
  revalidatePath(`/${orgSlug}`);
}

async function requireOrgMemberForEvent(
  actorUserId: string | null,
  organisationSlug: string,
  eventId: string,
) {
  if (!actorUserId) {
    return { ok: false as const, error: "You must be signed in." };
  }
  const session = { user: { id: actorUserId } };
  // Per operator, not per venue IP: every gate device shares the venue network.
  if (await isUserRateLimited("checkinUser", session.user.id)) {
    return { ok: false as const, error: "Too many check-in requests. Please try again shortly." };
  }
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false as const, error: "Organisation not found." };

  if (!(await canAccessEvent({ userId: session.user.id, organisationId: org.id, eventId, permission: EventPermission.CHECK_IN }))) {
    return { ok: false as const, error: "You do not have permission to operate check-in." };
  }

  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId: org.id },
  });
  if (!event) return { ok: false as const, error: "Event not found." };

  return {
    ok: true as const,
    event,
    orgSlug: org.slug,
    actorUserId: session.user.id,
  };
}

/**
 * The desk context for any actor (lib/core/actor.ts). A user goes through
 * `requireOrgMemberForEvent` unchanged (CHECK_IN access, per-operator
 * limit). A machine API client needs the checkins:write scope and its own
 * organisation, and counts against its per-client limit; its check-ins are
 * recorded with source "api" and `actorApiClientId`.
 */
async function requireCheckInActorForEvent(actor: CoreActor, organisationSlug: string, eventId: string) {
  if (actor.kind === "user") {
    const ctx = await requireOrgMemberForEvent(actor.userId, organisationSlug, eventId);
    return ctx.ok ? { ...ctx, actorApiClientId: null } : ctx;
  }
  const scopeRefusal = missingScope(actor, "checkins:write");
  if (scopeRefusal) return { ok: false as const, error: scopeRefusal.error, code: scopeRefusal.code };
  if (await isActorRateLimited(actor, "checkinUser", "user")) {
    return { ok: false as const, error: "Too many check-in requests. Please try again shortly." };
  }
  const org = await resolveActorOrganisation(actor, organisationSlug);
  if (!org) return { ok: false as const, error: "Organisation not found." };
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId: org.id } });
  if (!event) return { ok: false as const, error: "Event not found." };
  return { ok: true as const, event, orgSlug: org.slug, actorUserId: null, actorApiClientId: actor.apiClientId };
}

function actorFailure(ctx: { error: string; code?: "INSUFFICIENT_SCOPE" }): { ok: false; error: string; code?: "INSUFFICIENT_SCOPE" } {
  return ctx.code ? { ok: false, error: ctx.error, code: ctx.code } : { ok: false, error: ctx.error };
}

export function attendeeLabel(r: {
  user: { name: string | null; email: string | null } | null;
  guestName?: string | null;
  guestEmail: string | null;
}) {
  const name = r.user?.name?.trim();
  if (name) return name;
  const gn = r.guestName?.trim();
  if (gn) return gn;
  const email = r.user?.email ?? r.guestEmail;
  return email ?? "Guest";
}

const deskRsvpInclude = {
  user: { select: { name: true, email: true } },
  team: { select: { name: true } },
  crewMember: { select: { foodPreference: true } },
  attendanceCheck: { select: { response: true } },
  answers: { include: { field: { select: { key: true, label: true } } } },
  event: { select: { id: true, organisationId: true, slug: true } },
  eventInstance: {
    include: { series: { select: { organisationId: true } } },
  },
  pass: { select: { scanCode: true, bookingId: true } },
} satisfies Prisma.RSVPInclude;

async function resolveRsvpForToken(
  actorUserId: string | null,
  organisationSlug: string,
  eventId: string,
  rawInput: string,
) {
  const ctx = await requireOrgMemberForEvent(actorUserId, organisationSlug, eventId);
  if (!ctx.ok) return { ok: false as const, error: ctx.error, code: undefined };
  return resolveRsvpForTokenInContext(ctx, rawInput);
}

type DeskContext = Extract<Awaited<ReturnType<typeof requireOrgMemberForEvent>>, { ok: true }>;

/** `resolveRsvpForToken` for a caller that already passed the access and rate-limit checks. */
async function resolveRsvpForTokenInContext(ctx: DeskContext, rawInput: string) {
  const token = parseCheckInPayload(rawInput);
  if (!token) {
    return { ok: false as const, error: "Could not read a ticket code from that input." };
  }

  // A ticket's check-in code, or the ticket token an older QR carries (lib/core/passScan.ts).
  let rsvp = await prisma.rSVP.findFirst({
    where: scannedTicketWhere(token),
    include: deskRsvpInclude,
  });

  if (!rsvp) {
    // Not a ticket: an event-group pass QR (lib/core/passScan.ts) resolves to
    // this event's own registration for that pass, or to nothing.
    const scanned = await resolvePassScanCode(ctx.event, token);
    if (scanned.kind === "not-registered") return { ok: false as const, error: NOT_REGISTERED_MESSAGE, code: "NOT_REGISTERED" as const };
    if (scanned.kind === "registered") rsvp = await prisma.rSVP.findUnique({ where: { id: scanned.rsvpId }, include: deskRsvpInclude });
  }

  if (!rsvp) {
    return { ok: false as const, error: "No matching ticket found." };
  }

  const orgId = ctx.event.organisationId;
  if (rsvp.eventId && rsvp.event) {
    if (rsvp.event.organisationId !== orgId || rsvp.eventId !== ctx.event.id) {
      return { ok: false as const, error: "This ticket is not for this event." };
    }
  } else if (rsvp.eventInstanceId && rsvp.eventInstance) {
    // This station is for one standalone event. A series occurrence must be
    // checked in from its own dedicated workflow, never merely by org match.
    return { ok: false as const, error: "This ticket is not for this event." };
  } else {
    return { ok: false as const, error: "Invalid registration." };
  }

  return { ok: true as const, ctx, rsvp };
}

export async function previewCheckInByTokenForUser(
  actorUserId: string | null,
  input: unknown,
): Promise<ActionResult<CheckInPreviewData>> {
  const parsed = checkInByTokenSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId, rawInput, force } = parsed.data;
  const resolved = await resolveRsvpForToken(actorUserId, organisationSlug, eventId, rawInput);
  if (!resolved.ok) return resolved.code ? { ok: false, error: resolved.error, code: resolved.code } : { ok: false, error: resolved.error };

  const { ctx, rsvp } = resolved;
  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  const day = resolvedDay.day;
  const shown = await dayCheckInTime(ctx.event.id, rsvp, day);
  const gate = gateCheckInForStatus(rsvp.status, Boolean(force));
  const walkInPromotion = rsvp.status === "WAITLISTED" && rsvp.pass ? await previewWalkIn(ctx.event, rsvp.pass.scanCode, { kind: "desk", userId: ctx.actorUserId }) : null;
  const bookingCompanions = await loadBookingCompanions(ctx.event.id, rsvp, day);

  return {
    ok: true,
    data: {
      rsvpId: rsvp.id,
      displayName: attendeeLabel(rsvp),
      email: rsvp.user?.email ?? rsvp.guestEmail,
      status: rsvp.status,
      alreadyCheckedIn: Boolean(shown),
      checkedInAt: shown?.toISOString() ?? null,
      checkInQrToken: badgeQrValue(rsvp),
      checkInDetails: getCheckInDetails(rsvp.answers, rsvp.crewMember),
      registrationDetails: getRegistrationDetails(rsvp.answers),
      teamName: rsvp.team?.name ?? null,
      isCrew: rsvp.isCrew,
      attendance: deskAttendanceState(rsvp.attendanceCheck),
      ...dayFields(day, rsvp.checkedInAt),
      ...(bookingCompanions.length ? { bookingCompanions } : {}),
      ...(await mainEntryNoteFields(ctx.event, rsvp.passId)),
      gate,
      ...(walkInPromotion ? { walkInPromotion } : {}),
    },
  };
}

type DeskRsvp = {
  id: string;
  status: RsvpStatus;
  checkedInAt: Date | null;
  isCrew: boolean;
  guestName: string | null;
  guestEmail: string | null;
  eventId: string | null;
  eventInstanceId: string | null;
  scanCode: string;
  user: { name: string | null; email: string | null } | null;
  team: { name: string } | null;
  crewMember: { foodPreference: string } | null;
  attendanceCheck: { response: AttendanceResponse | null } | null;
  answers: Parameters<typeof getCheckInDetails>[0];
  event: { slug: string } | null;
  pass: { scanCode: string } | null;
};

/**
 * The commit half of a desk check-in, after the gate passed. For events with
 * per-day check-in it checks in on `day` (docs/DAILY_CHECK_IN.md), so a guest
 * who came yesterday is checked in again today; otherwise it is the
 * whole-event check-in exactly as before.
 */
async function commitDeskCheckIn(
  ctx: { event: { id: string }; orgSlug: string; actorUserId: string | null; actorApiClientId?: string | null },
  rsvp: DeskRsvp,
  day: CheckInDay | null,
  force: boolean,
  source: NonNullable<CheckInCoreOptions["source"]> | "venue-station" | "api",
): Promise<ActionResult<CheckInResultData>> {
  const result = (alreadyCheckedIn: boolean, checkedInAt: Date, firstCheckedInAt: Date | null): ActionResult<CheckInResultData> => ({
    ok: true,
    data: {
      rsvpId: rsvp.id,
      displayName: attendeeLabel(rsvp),
      email: rsvp.user?.email ?? rsvp.guestEmail,
      status: rsvp.status,
      alreadyCheckedIn,
      checkedInAt: checkedInAt.toISOString(),
      // A machine API client never receives a ticket or pass code (docs/DECISIONS.md).
      checkInQrToken: ctx.actorApiClientId ? null : badgeQrValue(rsvp),
      checkInDetails: getCheckInDetails(rsvp.answers, rsvp.crewMember),
      registrationDetails: getRegistrationDetails(rsvp.answers),
      teamName: rsvp.team?.name ?? null,
      isCrew: rsvp.isCrew,
      attendance: deskAttendanceState(rsvp.attendanceCheck),
      ...dayFields(day, firstCheckedInAt),
    },
  });

  const existing = await dayCheckInTime(ctx.event.id, rsvp, day);
  if (existing) return result(true, existing, rsvp.checkedInAt);

  const now = new Date();
  const committed = await commitCheckInProjection({ rsvpId: rsvp.id, actorUserId: ctx.actorUserId, ...(ctx.actorApiClientId ? { actorApiClientId: ctx.actorApiClientId } : {}), source, checkedInAt: now, force, day: day?.date ?? null });
  if (committed.state === "missing") return { ok: false, error: "RSVP not found." };
  if (committed.state === "ineligible") {
    const currentGate = gateCheckInForStatus(committed.status, force);
    return { ok: false, error: currentGate.ok ? "Check-in could not be completed." : currentGate.reason };
  }
  if (committed.state === "settings-changed") return { ok: false, error: CHECK_IN_SETTINGS_CHANGED };
  // The earliest entry on any day: a new day row moves RSVP.checkedInAt only earlier.
  const firstCheckedInAt = rsvp.checkedInAt && rsvp.checkedInAt < committed.checkedInAt ? rsvp.checkedInAt : committed.checkedInAt;
  if (committed.state === "already-checked-in") return result(true, committed.checkedInAt, rsvp.checkedInAt ?? committed.checkedInAt);

  revalidateAfterCheckIn(ctx.orgSlug, { eventId: rsvp.eventId, event: rsvp.event, eventInstanceId: rsvp.eventInstanceId });
  return result(false, committed.checkedInAt, firstCheckedInAt);
}

export async function checkInByTokenForUser(
  actorUserId: string | null,
  input: unknown,
  options: CheckInCoreOptions = {},
): Promise<ActionResult<CheckInResultData>> {
  const parsed = checkInByTokenSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId, rawInput, force } = parsed.data;
  const resolved = await resolveRsvpForToken(actorUserId, organisationSlug, eventId, rawInput);
  if (!resolved.ok) return resolved.code ? { ok: false, error: resolved.error, code: resolved.code } : { ok: false, error: resolved.error };
  const { ctx, rsvp } = resolved;

  const gate = gateCheckInForStatus(rsvp.status, Boolean(force));
  if (!gate.ok) {
    if (gate.blocked) {
      return {
        ok: false,
        error: gate.reason,
      };
    }
    return {
      ok: false,
      error: gate.reason,
      needsForce: true,
    };
  }

  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  if (resolvedDay.day && isFutureCheckInDay(ctx.event, resolvedDay.day.date)) return { ok: false, error: FUTURE_CHECK_IN_DAY };
  return withMainEntryNote(await commitDeskCheckIn(ctx, rsvp, resolvedDay.day, Boolean(force), options.source ?? "online"), ctx.event, rsvp.passId);
}

export async function undoCheckInForUser(actorUserId: string | null, input: unknown, options: CheckInCoreOptions = {}): Promise<ActionResult<{ walkInRemoved: boolean }>> {
  return forSignedInUser(actorUserId, (actor) => undoCheckInForActor(actor, input, options));
}

/** `undoCheckInForUser` for any actor; an API client needs checkins:write, and `options.source` is "api" for it whatever is passed. */
export async function undoCheckInForActor(actor: CoreActor, input: unknown, options: CheckInCoreOptions = {}): Promise<ActionResult<{ walkInRemoved: boolean }>> {
  const parsed = undoCheckInSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId, rsvpId } = parsed.data;
  const ctx = await requireCheckInActorForEvent(actor, organisationSlug, eventId);
  if (!ctx.ok) return actorFailure(ctx);

  const rsvp = await prisma.rSVP.findFirst({
    where: { id: rsvpId },
    include: {
      event: { select: { slug: true, organisationId: true } },
      eventInstance: {
        include: { series: { select: { organisationId: true } } },
      },
    },
  });
  if (!rsvp) return { ok: false, error: "RSVP not found." };

  const orgId = ctx.event.organisationId;
  if (rsvp.eventId) {
    if (rsvp.eventId !== ctx.event.id || rsvp.event?.organisationId !== orgId) {
      return { ok: false, error: "RSVP not found." };
    }
  } else if (rsvp.eventInstanceId) {
    return { ok: false, error: "RSVP not found." };
  } else {
    return { ok: false, error: "RSVP not found." };
  }

  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  const day = resolvedDay.day;
  let outcome: { undone: boolean; walkInRemoved: boolean };
  try {
    // Undoing a walk-in's only check-in also removes its registration (docs/EVENT_GROUPS.md).
    outcome = await commitUndoCheckInProjectionDetailed({
      rsvpId: rsvp.id,
      actorUserId: ctx.actorUserId,
      ...(ctx.actorApiClientId ? { actorApiClientId: ctx.actorApiClientId } : {}),
      source: ctx.actorApiClientId ? "api" : (options.source ?? "online"),
      day: day?.date ?? null,
    });
  } catch (error) {
    if (error instanceof CheckInSettingsChangedError) return { ok: false, error: CHECK_IN_SETTINGS_CHANGED };
    throw error;
  }
  if (!outcome.undone) return { ok: false, error: day ? `This attendee is not checked in on ${day.label}.` : "This attendee is not currently checked in." };
  // A user's undo is in the door log (CheckInEvent) as before; an API client's is also in the organisation audit log.
  if (ctx.actorApiClientId) {
    await recordAuditEvent({ action: "CHECK_IN_UNDONE", actorApiClientId: ctx.actorApiClientId, organisationId: ctx.event.organisationId, targetType: "RSVP", targetId: rsvp.id, metadata: { eventId: ctx.event.id, ...(day ? { day: day.date } : {}), walkInRemoved: outcome.walkInRemoved } });
  }

  revalidateAfterCheckIn(ctx.orgSlug, {
    eventId: rsvp.eventId,
    event: rsvp.event ? { slug: rsvp.event.slug } : null,
    eventInstanceId: rsvp.eventInstanceId,
  });
  return { ok: true, data: { walkInRemoved: outcome.walkInRemoved } };
}

/* ---------- Walk-in entry (docs/EVENT_GROUPS.md, "Walk-in entry") ---------- */

const walkInScanSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    rawInput: z.string().trim().min(1).max(2048),
    /** Add them even though the event is full (recorded in the audit log). */
    overrideCapacity: z.boolean().optional(),
    day: checkInDayInputSchema,
  })
  .strict();

export type WalkInPreviewData = WalkInPreview;

/**
 * The confirm dialog for a pass that isn't registered here, or is
 * waitlisted, at an event that takes walk-ins. Answers NOT_REGISTERED when a
 * walk-in isn't possible, exactly like the ordinary preview.
 */
export async function previewWalkInForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<WalkInPreviewData>> {
  const parsed = walkInScanSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(parsed.error) };
  const ctx = await requireOrgMemberForEvent(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const token = parseCheckInPayload(parsed.data.rawInput);
  if (!token) return { ok: false, error: "Could not read a ticket code from that input." };
  const preview = await previewWalkIn(ctx.event, token, { kind: "desk", userId: ctx.actorUserId });
  if (!preview) return { ok: false, error: NOT_REGISTERED_MESSAGE, code: "NOT_REGISTERED" };
  return { ok: true, data: preview };
}

export type WalkInResultData = CheckInResultData & {
  /** "added": a new walk-in registration; "promoted": confirmed from the waitlist; null: already registered. */
  walkIn: "added" | "promoted" | null;
  /** Confirmed places taken after this scan, and the capacity (null: unlimited). */
  placesTaken: number | null;
  capacity: number | null;
};

/**
 * Admits a pass holder at the desk: adds and checks in a walk-in, confirms
 * and checks in a waitlisted registration while there is room, or checks in
 * an existing registration. Full answers CAPACITY_FULL with the count unless
 * `overrideCapacity` is set; the override is audited.
 */
export async function admitWalkInForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<WalkInResultData>> {
  const parsed = walkInScanSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(parsed.error) };
  const ctx = await requireOrgMemberForEvent(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const token = parseCheckInPayload(parsed.data.rawInput);
  if (!token) return { ok: false, error: "Could not read a ticket code from that input." };
  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  if (resolvedDay.day && isFutureCheckInDay(ctx.event, resolvedDay.day.date)) return { ok: false, error: FUTURE_CHECK_IN_DAY };
  return admitWalkInInContext(ctx, token, resolvedDay.day, Boolean(parsed.data.overrideCapacity));
}

async function admitWalkInInContext(ctx: DeskContext, token: string, day: CheckInDay | null, overrideCapacity: boolean): Promise<ActionResult<WalkInResultData>> {
  const outcome = await admitWalkIn(ctx.event.id, token, { kind: "desk", userId: ctx.actorUserId }, { overrideCapacity, day: day?.date ?? null, source: "online" });
  switch (outcome.state) {
    case "full":
      return { ok: false, error: walkInFullMessage(outcome.placesTaken, outcome.capacity), code: "CAPACITY_FULL" };
    case "not-allowed":
      return { ok: false, error: NOT_REGISTERED_MESSAGE, code: "NOT_REGISTERED" };
    case "unknown":
      return { ok: false, error: "No matching ticket found." };
    case "closed":
      return { ok: false, error: WALK_IN_CLOSED };
    case "settings-changed":
      return { ok: false, error: CHECK_IN_SETTINGS_CHANGED };
    case "ineligible": {
      const gate = gateCheckInForStatus(outcome.status, false);
      return { ok: false, error: gate.ok ? "Check-in could not be completed." : gate.reason };
    }
  }
  const rsvp = await prisma.rSVP.findUnique({ where: { id: outcome.rsvpId }, include: deskRsvpInclude });
  if (!rsvp) return { ok: false, error: "RSVP not found." };
  const walkIn = outcome.state === "added" ? "added" : outcome.state === "promoted" ? "promoted" : null;
  if (outcome.state !== "already-checked-in") revalidateAfterCheckIn(ctx.orgSlug, { eventId: rsvp.eventId, event: rsvp.event, eventInstanceId: rsvp.eventInstanceId });
  return {
    ok: true,
    data: {
      rsvpId: rsvp.id,
      displayName: attendeeLabel(rsvp),
      email: rsvp.user?.email ?? rsvp.guestEmail,
      status: rsvp.status,
      alreadyCheckedIn: outcome.state === "already-checked-in",
      checkedInAt: outcome.checkedInAt.toISOString(),
      checkInQrToken: badgeQrValue(rsvp),
      checkInDetails: getCheckInDetails(rsvp.answers, rsvp.crewMember),
      registrationDetails: getRegistrationDetails(rsvp.answers),
      teamName: rsvp.team?.name ?? null,
      isCrew: rsvp.isCrew,
      attendance: deskAttendanceState(rsvp.attendanceCheck),
      ...dayFields(day, rsvp.checkedInAt),
      walkIn,
      placesTaken: walkIn ? (outcome as { placesTaken: number }).placesTaken : null,
      capacity: ctx.event.capacity,
      ...(await mainEntryNoteFields(ctx.event, rsvp.passId)),
    },
  };
}

export type LookupRow = {
  rsvpId: string;
  displayName: string;
  email: string | null;
  status: string;
  checkedInAt: string | null;
  /** Registration time and account/guest flag, used by the mobile API's guest DTO. */
  registeredAt?: string;
  isGuest?: boolean;
  /** TEAM events: the attendee's team name (web desk and the mobile `Guest.teamName`). */
  teamName?: string | null;
  /** Attendance confirmation reply badge (web desk only); null when never asked. */
  attendance?: AttendanceState | null;
  /** Per-day events only: the first entry on any day. `checkedInAt` is then the chosen day's. */
  firstCheckedInAt?: string | null;
  /** The PIN door station only: whether it may undo this check-in (`stationUndoableIds`). */
  stationMayUndo?: boolean;
};

export type OfflineCheckInRosterRow = LookupRow & {
  /**
   * Events with per-day check-in (docs/DAILY_CHECK_IN.md): the check-in time
   * for each event day (`YYYY-MM-DD`). `checkedInAt` is then the check-in for
   * the roster's day ("today" when it was generated), so an older client that
   * only reads `checkedInAt` blocks only same-day repeats. Absent otherwise.
   */
  dayCheckIns?: Record<string, string>;
  /**
   * SHA-256 (hex) of each code a scan of this registration can carry: its
   * check-in code (`scanCodeHash`, what its QR holds), its ticket token
   * (`ticketTokenHash`, what a QR issued before check-in codes holds) and,
   * for a pass registration, the pass QR. The offline desk hashes what it
   * scans and matches these, so a roster saved on a shared device holds no
   * codes (docs/SECURITY.md).
   */
  scanCodeHash: string;
  ticketTokenHash: string;
  passScanCodeHash: string | null;
  /**
   * The raw check-in code and pass QR, only with `includeRawScanCodes` (the
   * mobile roster, for apps that match raw values; docs/MOBILE_API.md). They
   * only let staff check the holder in. The ticket token is never in a
   * roster, and the web offline desk receives hashes only.
   */
  scanCode?: string;
  /** Event-group pass QR for a pass registration (lib/core/passScan.ts); null otherwise. */
  passScanCode?: string | null;
  /**
   * Pass registrations only: the same opaque value for everyone in one
   * booking (lib/offlineBookingKey.ts), never the booking id, so the offline
   * desk can offer "Check in all". Absent for ordinary registrations.
   */
  bookingKey?: string;
  checkInDetails: CheckInDetail[];
  registrationDetails: RegistrationDetail[];
};

/**
 * The offline roster. For events with per-day check-in it also carries the
 * event's days and the operating-day settings, so the device can work out
 * "today" while offline (lib/offline-checkin.client.ts).
 */
export type OfflineCheckInRoster = {
  generatedAt: string;
  /** Whether the event is in an event group, so pass QR codes can match. */
  isGrouped: boolean;
  /** The event takes walk-ins (docs/EVENT_GROUPS.md): offline, the desk says they need a connection. */
  walkIns: boolean;
  rows: OfflineCheckInRosterRow[];
  dailyCheckIn?: true;
  checkInDays?: CheckInDay[];
  /** The day `rows[].checkedInAt` describes. */
  rosterDay?: string;
  timezone?: string;
  checkInDayStartMinute?: number;
};

/** SHA-256 hex of an offline-matchable code, exactly as the desk hashes a scan (lib/offline-checkin.client.ts). */
export function offlineCodeHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export async function downloadOfflineCheckInRosterForUser(
  actorUserId: string | null,
  input: unknown,
  /** The mobile roster keeps the raw check-in code and pass QR for now (contract 1.12.0); never the ticket token. */
  options: { includeRawScanCodes?: boolean } = {},
): Promise<ActionResult<OfflineCheckInRoster>> {
  const parsed = offlineCheckInRosterSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Invalid offline roster request." };
  }

  const { organisationSlug, eventId } = parsed.data;
  const ctx = await requireOrgMemberForEvent(actorUserId, organisationSlug, eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };

  // The whole roster in two set-based reads (registrations with their user
  // and team joined in SQL, then every answer of those registrations), not a
  // relation lookup per registration id.
  const rosterStatuses: RsvpStatus[] = ["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL"];
  const [rsvps, answers] = await Promise.all([
    prisma.$queryRaw<
      Array<{ id: string; checkInToken: string; scanCode: string; passScanCode: string | null; bookingId: string | null; guestName: string | null; guestEmail: string | null; status: RsvpStatus; checkedInAt: Date | null; createdAt: Date; userId: string | null; userName: string | null; userEmail: string | null; teamName: string | null; attendanceResponse: AttendanceResponse | null; attendanceAsked: boolean }>
    >`
      SELECT r."id", r."checkInToken", r."scanCode", p."scanCode" AS "passScanCode", p."bookingId", r."guestName", r."guestEmail", r."status", r."checkedInAt", r."createdAt", r."userId",
        u."name" AS "userName", u."email" AS "userEmail", t."name" AS "teamName",
        ac."response" AS "attendanceResponse", (ac."id" IS NOT NULL) AS "attendanceAsked"
      FROM "RSVP" r
      LEFT JOIN "User" u ON u."id" = r."userId"
      LEFT JOIN "Team" t ON t."id" = r."teamId"
      LEFT JOIN "AttendanceCheck" ac ON ac."rsvpId" = r."id"
      LEFT JOIN "Pass" p ON p."id" = r."passId"
      WHERE r."eventId" = ${ctx.event.id} AND r."status"::text IN (${Prisma.join(rosterStatuses)})
      ORDER BY r."createdAt" DESC`,
    prisma.rsvpAnswer.findMany({
      where: { rsvp: { eventId: ctx.event.id, status: { in: rosterStatuses } } },
      select: { rsvpId: true, valueText: true, valueBool: true, valueNumber: true, valueDate: true, field: { select: { key: true, label: true } } },
      orderBy: { id: "asc" },
    }),
  ]);
  const answersByRsvp = new Map<string, typeof answers>();
  for (const answer of answers) {
    const list = answersByRsvp.get(answer.rsvpId);
    if (list) list.push(answer);
    else answersByRsvp.set(answer.rsvpId, [answer]);
  }

  const generatedAt = new Date();
  const daily = ctx.event.dailyCheckIn ? { days: eventCheckInDays(ctx.event), today: currentCheckInDay(ctx.event, generatedAt) } : null;
  const dayRows = daily
    ? await prisma.rsvpDayCheckIn.findMany({ where: { eventId: ctx.event.id }, select: { rsvpId: true, day: true, checkedInAt: true } })
    : [];
  const daysByRsvp = new Map<string, Record<string, string>>();
  for (const row of dayRows) {
    const entry = daysByRsvp.get(row.rsvpId) ?? {};
    entry[checkInDayFromDbDate(row.day)] = row.checkedInAt.toISOString();
    daysByRsvp.set(row.rsvpId, entry);
  }

  return {
    ok: true,
    data: {
      generatedAt: generatedAt.toISOString(),
      ...(daily
        ? { dailyCheckIn: true as const, checkInDays: daily.days, rosterDay: daily.today.date, timezone: ctx.event.timezone, checkInDayStartMinute: ctx.event.checkInDayStartMinute }
        : {}),
      // Lets the offline matcher answer "not found" for pass codes at events
      // outside any group, as the online desk does (lib/core/passScan.ts).
      isGrouped: ctx.event.eventGroupId != null,
      // Walk-ins are never queued offline: they need the Event lock to count places.
      walkIns: ctx.event.eventGroupId != null && allowsWalkIns(ctx.event),
      rows: rsvps.map((r) => {
        const user = r.userId ? { name: r.userName, email: r.userEmail } : null;
        const rsvpAnswers = answersByRsvp.get(r.id) ?? [];
        return {
          rsvpId: r.id,
          scanCodeHash: offlineCodeHash(r.scanCode),
          // The token itself never leaves the server here: only its digest, so older QR codes still match offline.
          ticketTokenHash: offlineCodeHash(r.checkInToken),
          passScanCodeHash: r.passScanCode ? offlineCodeHash(r.passScanCode) : null,
          ...(options.includeRawScanCodes ? { scanCode: r.scanCode, passScanCode: r.passScanCode } : {}),
          ...(r.bookingId ? { bookingKey: offlineBookingKey(ctx.event.id, r.bookingId) } : {}),
          displayName: attendeeLabel({ user, guestName: r.guestName, guestEmail: r.guestEmail }),
          email: user?.email ?? r.guestEmail,
          status: r.status,
          checkedInAt: daily ? (daysByRsvp.get(r.id)?.[daily.today.date] ?? null) : (r.checkedInAt?.toISOString() ?? null),
          ...(daily ? { dayCheckIns: daysByRsvp.get(r.id) ?? {} } : {}),
          registeredAt: r.createdAt.toISOString(),
          isGuest: r.userId == null,
          checkInDetails: getCheckInDetails(rsvpAnswers),
          registrationDetails: getRegistrationDetails(rsvpAnswers),
          teamName: r.teamName,
          attendance: deskAttendanceState(r.attendanceAsked ? { response: r.attendanceResponse } : null),
        };
      }),
    },
  };
}

export { OFFLINE_SYNC_RATE_LIMITED };

/** A queued offline check-in older than a later undo of the same person (and day). */
export const OFFLINE_CHECK_IN_UNDONE_LATER = "This check-in was undone after it was scanned offline, so it wasn't applied. Check the guest in again if they are here.";

/**
 * The time of the latest undo (`CHECK_IN_UNDONE` in the door log) for each
 * of these registrations, keyed `<rsvpId>:<day>` (`YYYY-MM-DD`, or empty for
 * a whole-event undo).
 */
async function latestUndoTimes(rsvpIds: string[]): Promise<Map<string, Date>> {
  if (rsvpIds.length === 0) return new Map();
  const rows = await prisma.checkInEvent.groupBy({
    by: ["rsvpId", "day"],
    where: { rsvpId: { in: [...new Set(rsvpIds)] }, action: "CHECK_IN_UNDONE" },
    _max: { occurredAt: true },
  });
  const times = new Map<string, Date>();
  for (const row of rows) {
    if (row.rsvpId && row._max.occurredAt) times.set(`${row.rsvpId}:${row.day ? checkInDayFromDbDate(row.day) : ""}`, row._max.occurredAt);
  }
  return times;
}

export type OfflineSyncResult = {
  syncedIds: string[];
  alreadyCheckedInIds: string[];
  failed: { rsvpId: string; error: string; clientMutationId?: string; day?: string }[];
  /**
   * The queued entries (by `clientMutationId`) that are done: synced or
   * already checked in. With per-day check-in one person can be queued for
   * two days in one batch, so clients clear their queue by this list. An
   * entry refused for good because the check-in was undone after the scan
   * (`OFFLINE_CHECK_IN_UNDONE_LATER`) is done too, and is also in `failed`
   * with that reason.
   */
  completedMutationIds: string[];
};

export async function syncOfflineCheckInsForUser(
  actorUserId: string | null,
  input: unknown,
): Promise<ActionResult<OfflineSyncResult>> {
  const parsed = syncOfflineCheckInsSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Invalid offline check-in queue." };
  }

  const { organisationSlug, eventId, checkIns } = parsed.data;
  const ctx = await requireOrgMemberForEvent(actorUserId, organisationSlug, eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };

  const rsvps = await prisma.rSVP.findMany({
    where: { eventId: ctx.event.id, id: { in: checkIns.map((checkIn) => checkIn.rsvpId) } },
    select: { id: true, status: true, checkedInAt: true },
  });
  const rsvpById = new Map(rsvps.map((rsvp) => [rsvp.id, rsvp]));
  const syncedIds: string[] = [];
  const alreadyCheckedInIds: string[] = [];
  const failed: OfflineSyncResult["failed"] = [];
  const completedMutationIds: string[] = [];
  // One entry per person, or per person and day on events with per-day check-in.
  const seenKeys = new Set<string>();
  const daily = ctx.event.dailyCheckIn;
  const eventDays = daily ? new Set(eventCheckInDays(ctx.event).map((day) => day.date)) : null;
  type Pending = { checkIn: (typeof checkIns)[number]; rsvpId: string; day: string | null; checkedInAt: Date; fail: (error: string) => void };
  const pending: Pending[] = [];

  for (const checkIn of checkIns) {
    // A queued item without a day (an older client, or an item queued before
    // the setting was on) counts for the day its scan time falls on.
    let day: string | null = null;
    if (daily) {
      if (checkIn.day != null) {
        if (!isCheckInDayDate(checkIn.day) || !eventDays!.has(checkIn.day)) {
          failed.push({ rsvpId: checkIn.rsvpId, clientMutationId: checkIn.clientMutationId, day: checkIn.day, error: "Pick a day of this event." });
          continue;
        }
        day = checkIn.day;
        // Judged against the scan time, so a queue synced days later still counts.
        if (isFutureCheckInDay(ctx.event, day, new Date(checkIn.checkedInAt))) {
          failed.push({ rsvpId: checkIn.rsvpId, clientMutationId: checkIn.clientMutationId, day, error: FUTURE_CHECK_IN_DAY });
          continue;
        }
      } else {
        day = checkInDayForInstant(ctx.event, checkIn.checkedInAt).date;
      }
    }
    const key = day ? `${checkIn.rsvpId}:${day}` : checkIn.rsvpId;
    const fail = (error: string) => failed.push({ rsvpId: checkIn.rsvpId, error, ...(day ? { clientMutationId: checkIn.clientMutationId, day } : {}) });
    if (seenKeys.has(key)) {
      fail("Duplicate offline check-in entry.");
      continue;
    }
    seenKeys.add(key);
    const rsvp = rsvpById.get(checkIn.rsvpId);
    if (!rsvp) {
      fail("RSVP not found for this event.");
      continue;
    }
    const gate = gateCheckInForStatus(rsvp.status, checkIn.force);
    if (!gate.ok) {
      fail(gate.reason);
      continue;
    }
    const checkedInAt = new Date(checkIn.checkedInAt);
    const earliest = ctx.event.startDateTime.getTime() - 24 * 60 * 60_000;
    const latest = Math.min(Date.now() + 5 * 60_000, ctx.event.endDateTime.getTime() + 60 * 60_000);
    if (checkedInAt.getTime() < earliest || checkedInAt.getTime() > latest) {
      fail("Offline check-in time is outside the event operating window.");
      continue;
    }
    // Whole-event check-in: an existing check-in settles it.
    if (!day && rsvp.checkedInAt) {
      alreadyCheckedInIds.push(rsvp.id);
      completedMutationIds.push(checkIn.clientMutationId);
      continue;
    }
    pending.push({ checkIn, rsvpId: rsvp.id, day, checkedInAt, fail });
  }

  // Day check-ins already on record (a queue re-sent after a lost reply, or
  // another desk was first) are settled by one set-based read, not a
  // transaction each.
  const dayPending = pending.filter((item) => item.day);
  const existingDays = dayPending.length
    ? await prisma.rsvpDayCheckIn.findMany({
        where: { eventId: ctx.event.id, rsvpId: { in: [...new Set(dayPending.map((item) => item.rsvpId))] }, day: { in: [...new Set(dayPending.map((item) => item.day!))].map(checkInDayToDbDate) } },
        select: { rsvpId: true, day: true },
      })
    : [];
  const doneDays = new Set(existingDays.map((row) => `${row.rsvpId}:${checkInDayFromDbDate(row.day)}`));
  const notYetDone = pending.filter((item) => {
    if (!item.day || !doneDays.has(`${item.rsvpId}:${item.day}`)) return true;
    alreadyCheckedInIds.push(item.rsvpId);
    completedMutationIds.push(item.checkIn.clientMutationId);
    return false;
  });

  // A check-in that staff undid after this offline scan was made (the queue
  // was sent again after a lost reply, or synced late) stays undone: the undo
  // is the later decision. Compared with the latest undo of the same person
  // (and day) in the door log, from one set-based read.
  const undoneAt = await latestUndoTimes(notYetDone.map((item) => item.rsvpId));
  // The item is settled (listed in `completedMutationIds`, so the desk drops
  // it from its queue) and also reported in `failed` with the reason.
  const toCommit = notYetDone.filter((item) => {
    const undone = undoneAt.get(`${item.rsvpId}:${item.day ?? ""}`);
    if (!undone || undone.getTime() < item.checkedInAt.getTime()) return true;
    failed.push({ rsvpId: item.rsvpId, error: OFFLINE_CHECK_IN_UNDONE_LATER, clientMutationId: item.checkIn.clientMutationId, ...(item.day ? { day: item.day } : {}) });
    completedMutationIds.push(item.checkIn.clientMutationId);
    return false;
  });

  // Each write counts against the operator's own sync allowance
  // (`checkinSync`, apart from `checkinUser` so a backlog never uses up their
  // live scans), so one call can't run hundreds of transactions on a single
  // unit. Items over the allowance stay queued.
  const allowed = await chargeUserRateLimit("checkinSync", ctx.actorUserId, toCommit.length);

  for (const [index, item] of toCommit.entries()) {
    if (index >= allowed) {
      item.fail(OFFLINE_SYNC_RATE_LIMITED);
      continue;
    }
    const { checkIn, fail } = item;
    const committed = await commitCheckInProjection({
      rsvpId: item.rsvpId,
      actorUserId: ctx.actorUserId,
      source: "offline-sync",
      checkedInAt: item.checkedInAt,
      force: checkIn.force,
      day: item.day,
    });
    if (committed.state === "checked-in") {
      syncedIds.push(item.rsvpId);
      completedMutationIds.push(checkIn.clientMutationId);
    } else if (committed.state === "already-checked-in") {
      alreadyCheckedInIds.push(item.rsvpId);
      completedMutationIds.push(checkIn.clientMutationId);
    } else if (committed.state === "settings-changed") {
      fail(CHECK_IN_SETTINGS_CHANGED);
    } else {
      const currentGate = committed.state === "ineligible" ? gateCheckInForStatus(committed.status, checkIn.force) : null;
      fail(committed.state === "missing" ? "RSVP not found for this event." : currentGate?.ok ? "Check-in could not be completed." : currentGate!.reason);
    }
  }

  if (syncedIds.length > 0) {
    revalidatePath(`/dashboard/${ctx.orgSlug}/event/${ctx.event.id}`);
    revalidatePath(`/dashboard/${ctx.orgSlug}/event/${ctx.event.id}/check-in`);
  }

  return { ok: true, data: { syncedIds, alreadyCheckedInIds, failed, completedMutationIds } };
}

export async function lookupAttendeesForCheckInForUser(
  actorUserId: string | null,
  input: unknown,
): Promise<ActionResult<{ rows: LookupRow[] }>> {
  const parsed = attendeeLookupSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId, query } = parsed.data;
  const ctx = await requireOrgMemberForEvent(actorUserId, organisationSlug, eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };

  const q = query.trim().toLowerCase();
  if (q.length < 2) {
    return { ok: true, data: { rows: [] } };
  }

  const rsvps = await prisma.rSVP.findMany({
    where: {
      eventId: ctx.event.id,
      OR: [
        { guestEmail: { contains: q, mode: "insensitive" } },
        { guestName: { contains: q, mode: "insensitive" } },
        { user: { email: { contains: q, mode: "insensitive" } } },
        { user: { name: { contains: q, mode: "insensitive" } } },
        // TEAM events: typing a team name lists its members. The team is
        // matched inside this event only.
        { team: { eventId: ctx.event.id, name: { contains: q, mode: "insensitive" } } },
      ],
    },
    take: 12,
    include: { user: { select: { name: true, email: true } }, team: { select: { name: true } }, attendanceCheck: { select: { response: true } } },
    orderBy: { createdAt: "desc" },
  });

  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  const day = resolvedDay.day;
  // Per-day events: each row shows the chosen day's check-in (docs/DAILY_CHECK_IN.md).
  const dayTimes = day ? await dayCheckInTimes(ctx.event.id, rsvps.map((r) => r.id), day.date) : null;
  const rows: LookupRow[] = rsvps.map((r) => ({
    rsvpId: r.id,
    displayName: attendeeLabel(r),
    email: r.user?.email ?? r.guestEmail,
    status: r.status,
    checkedInAt: (dayTimes ? dayTimes.get(r.id) ?? null : r.checkedInAt)?.toISOString() ?? null,
    ...(day ? { firstCheckedInAt: r.checkedInAt?.toISOString() ?? null } : {}),
    registeredAt: r.createdAt.toISOString(),
    isGuest: r.userId == null,
    teamName: r.team?.name ?? null,
    attendance: deskAttendanceState(r.attendanceCheck),
  }));

  return { ok: true, data: { rows } };
}

/**
 * Loads the same door details used by QR preview before a staff member confirms
 * a check-in selected from attendee search.
 */
export async function previewCheckInByRsvpIdForUser(
  actorUserId: string | null,
  input: unknown,
): Promise<ActionResult<CheckInPreviewData>> {
  const parsed = checkInByRsvpIdSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId, rsvpId, force } = parsed.data;
  const ctx = await requireOrgMemberForEvent(actorUserId, organisationSlug, eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };

  const rsvp = await prisma.rSVP.findFirst({
    where: { id: rsvpId, eventId: ctx.event.id },
    include: {
      user: { select: { name: true, email: true } },
      team: { select: { name: true } },
      crewMember: { select: { foodPreference: true } },
      attendanceCheck: { select: { response: true } },
      answers: { include: { field: { select: { key: true, label: true } } } },
      pass: { select: { scanCode: true, bookingId: true } },
    },
  });
  if (!rsvp) return { ok: false, error: "RSVP not found." };
  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  const day = resolvedDay.day;
  const shown = await dayCheckInTime(ctx.event.id, rsvp, day);
  const bookingCompanions = await loadBookingCompanions(ctx.event.id, rsvp, day);

  return {
    ok: true,
    data: {
      rsvpId: rsvp.id,
      displayName: attendeeLabel(rsvp),
      email: rsvp.user?.email ?? rsvp.guestEmail,
      status: rsvp.status,
      alreadyCheckedIn: Boolean(shown),
      checkedInAt: shown?.toISOString() ?? null,
      checkInQrToken: badgeQrValue(rsvp),
      checkInDetails: getCheckInDetails(rsvp.answers, rsvp.crewMember),
      registrationDetails: getRegistrationDetails(rsvp.answers),
      teamName: rsvp.team?.name ?? null,
      isCrew: rsvp.isCrew,
      attendance: deskAttendanceState(rsvp.attendanceCheck),
      ...dayFields(day, rsvp.checkedInAt),
      ...(bookingCompanions.length ? { bookingCompanions } : {}),
      ...(await mainEntryNoteFields(ctx.event, rsvp.passId)),
      gate: gateCheckInForStatus(rsvp.status, Boolean(force)),
    },
  };
}

export async function checkInByRsvpIdForUser(
  actorUserId: string | null,
  input: unknown,
  options: CheckInCoreOptions = {},
): Promise<ActionResult<CheckInResultData>> {
  return forSignedInUser(actorUserId, (actor) => checkInByRsvpIdForActor(actor, input, options));
}

/**
 * `checkInByRsvpIdForUser` for any actor. An API client needs checkins:write;
 * its check-in is recorded with source "api", and its result never carries
 * the ticket or pass code (`checkInQrToken` is null).
 */
export async function checkInByRsvpIdForActor(
  actor: CoreActor,
  input: unknown,
  options: CheckInCoreOptions = {},
): Promise<ActionResult<CheckInResultData>> {
  const parsed = checkInByRsvpIdSchema.safeParse(input);

  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId, rsvpId, force } = parsed.data;
  const ctx = await requireCheckInActorForEvent(actor, organisationSlug, eventId);
  if (!ctx.ok) return actorFailure(ctx);

  const rsvp = await prisma.rSVP.findFirst({
    where: { id: rsvpId, eventId: ctx.event.id },
    include: {
      user: { select: { name: true, email: true } },
      team: { select: { name: true } },
      crewMember: { select: { foodPreference: true } },
      attendanceCheck: { select: { response: true } },
      answers: { include: { field: { select: { key: true, label: true } } } },
      event: { select: { slug: true } },
      eventInstance: { select: { id: true } },
      pass: { select: { scanCode: true } },
    },
  });
  if (!rsvp) return { ok: false, error: "RSVP not found." };

  const gate = gateCheckInForStatus(rsvp.status, Boolean(force));
  if (!gate.ok) {
    if (gate.blocked) {
      return { ok: false, error: gate.reason };
    }
    return {
      ok: false,
      error: gate.reason,
      needsForce: true,
    };
  }

  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  if (resolvedDay.day && isFutureCheckInDay(ctx.event, resolvedDay.day.date)) return { ok: false, error: FUTURE_CHECK_IN_DAY };
  const committed = await withMainEntryNote(await commitDeskCheckIn(ctx, rsvp, resolvedDay.day, Boolean(force), ctx.actorApiClientId ? "api" : (options.source ?? "online")), ctx.event, rsvp.passId);
  // A user's check-in is in the door log (CheckInEvent) as before; an API client's is also in the organisation audit log.
  if (ctx.actorApiClientId && committed.ok && committed.data && !committed.data.alreadyCheckedIn) {
    await recordAuditEvent({ action: "CHECK_IN_RECORDED", actorApiClientId: ctx.actorApiClientId, organisationId: ctx.event.organisationId, targetType: "RSVP", targetId: rsvp.id, metadata: { eventId: ctx.event.id, ...(resolvedDay.day ? { day: resolvedDay.day.date } : {}), forced: Boolean(force) } });
  }
  return committed;
}

const checkInBookingSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    rsvpId: z.string().trim().min(1).max(128),
    day: checkInDayInputSchema,
  })
  .strict();

const recentCheckInsSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(200),
    eventId: z.string().trim().min(1).max(128),
    cursor: recentCheckInsCursorSchema,
    day: checkInDayInputSchema,
  })
  .strict();

/** "Load more" on the desk's Recent check-ins: the same CHECK_IN access and rate limit as the desk. */
export async function loadRecentCheckInsForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<RecentCheckInsPage>> {
  const parsed = recentCheckInsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input." };
  const ctx = await requireOrgMemberForEvent(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  return { ok: true, data: await listRecentCheckIns(ctx.event.id, parsed.data.cursor ?? null, resolvedDay.day?.date ?? null) };
}

export type BookingCheckInOutcome = {
  rsvpId: string;
  displayName: string;
  outcome: "checked-in" | "already" | "skipped";
  /** Why a person was skipped (not confirmed, a settings change, ...). */
  reason?: string;
};

export type BookingCheckInData = {
  /** One entry per person in the booking registered for this event, scanned person first. */
  people: BookingCheckInOutcome[];
  /** The scanned person's desk result, when they were checked in or already were. */
  scanned: CheckInResultData | null;
};

/**
 * "Check in all" at the desk (docs/EVENT_GROUPS.md, "Check in a whole
 * booking"): checks in the scanned pass registration and everyone else in its
 * booking registered for this event, each through the ordinary desk commit
 * (`commitCheckInProjection`), so each person gets their own check-in record,
 * history entry and live update, on the chosen day for per-day events. It
 * never overrides: anyone not confirmed is skipped and listed, to be checked
 * in one by one. Needs the event's CHECK_IN access, rate limited once.
 */
export async function checkInBookingForUser(actorUserId: string | null, input: unknown, options: CheckInCoreOptions = {}): Promise<ActionResult<BookingCheckInData>> {
  const parsed = checkInBookingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(parsed.error) };
  const { organisationSlug, eventId, rsvpId } = parsed.data;
  const ctx = await requireOrgMemberForEvent(actorUserId, organisationSlug, eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };

  const scanned = await prisma.rSVP.findFirst({ where: { id: rsvpId, eventId: ctx.event.id }, select: { id: true, pass: { select: { bookingId: true } } } });
  if (!scanned) return { ok: false, error: "RSVP not found." };
  if (!scanned.pass) return { ok: false, error: "This registration isn't part of a group booking." };
  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  const day = resolvedDay.day;
  if (day && isFutureCheckInDay(ctx.event, day.date)) return { ok: false, error: FUTURE_CHECK_IN_DAY };

  return { ok: true, data: await checkInBookingInContext(ctx, scanned.id, scanned.pass.bookingId, day, options.source ?? "online") };
}

/**
 * The shared half of "Check in all", for the desk and the PIN door station
 * (app/api/check-in/station/route.ts), after the caller resolved the scanned
 * registration, its booking and the day. Each person goes through the
 * ordinary commit, never with an override; anyone not confirmed is skipped.
 * `label` names each person in `people` (the station masks emails).
 */
export async function checkInBookingInContext(
  ctx: { event: Parameters<typeof mainEntryNoteFields>[0] & { id: string }; orgSlug: string; actorUserId: string | null },
  scannedRsvpId: string,
  bookingId: string,
  day: CheckInDay | null,
  source: NonNullable<CheckInCoreOptions["source"]> | "venue-station",
  label: (row: Parameters<typeof attendeeLabel>[0] & { id: string }) => string = attendeeLabel,
): Promise<BookingCheckInData> {
  const rows = await prisma.rSVP.findMany({
    where: { eventId: ctx.event.id, pass: { bookingId } },
    include: { ...deskRsvpInclude, pass: { select: { scanCode: true, bookingId: true, sortOrder: true, name: true } } },
  });
  rows.sort((a, b) => (a.id === scannedRsvpId ? -1 : b.id === scannedRsvpId ? 1 : (a.pass?.sortOrder ?? 0) - (b.pass?.sortOrder ?? 0)));

  const people: BookingCheckInOutcome[] = [];
  let scannedResult: CheckInResultData | null = null;
  for (const row of rows) {
    const displayName = label(row);
    const gate = gateCheckInForStatus(row.status, false);
    if (!gate.ok) {
      people.push({ rsvpId: row.id, displayName, outcome: "skipped", reason: gate.reason });
      continue;
    }
    const result = await commitDeskCheckIn(ctx, row, day, false, source);
    if (!result.ok) {
      people.push({ rsvpId: row.id, displayName, outcome: "skipped", reason: result.error });
      continue;
    }
    people.push({ rsvpId: row.id, displayName, outcome: result.data!.alreadyCheckedIn ? "already" : "checked-in" });
    // The scanned person's result carries the main-entry note, as a one-person check-in does.
    if (row.id === scannedRsvpId) {
      const noted = await withMainEntryNote(result, ctx.event, row.passId);
      scannedResult = noted.ok ? noted.data! : result.data!;
    }
  }
  return { people, scanned: scannedResult };
}

/* ---------- Fast scan (docs/EVENT_GROUPS.md, "Fast scan mode") ---------- */

const fastScanSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    rawInput: z.string().trim().min(1).max(2048),
    day: checkInDayInputSchema,
  })
  .strict();

/**
 * One scan, no confirm tap: the desk's fast scan mode. A ticket, or a pass
 * registered here, is checked in exactly as a confirmed preview would be
 * (never with the waitlist override). At an event that takes walk-ins a pass
 * code goes through `admitWalkIn`, which also adds a walk-in or confirms a
 * waitlisted pass while there is room; it never overrides capacity. Errors
 * keep their codes (CAPACITY_FULL, NOT_REGISTERED) so the desk can show
 * the right result.
 */
export async function fastScanForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<WalkInResultData>> {
  const parsed = fastScanSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(parsed.error) };
  const ctx = await requireOrgMemberForEvent(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const token = parseCheckInPayload(parsed.data.rawInput);
  if (!token) return { ok: false, error: "Could not read a ticket code from that input." };
  const resolvedDay = deskCheckInDay(ctx.event, parsed.data.day);
  if (!resolvedDay.ok) return { ok: false, error: resolvedDay.error };
  if (resolvedDay.day && isFutureCheckInDay(ctx.event, resolvedDay.day.date)) return { ok: false, error: FUTURE_CHECK_IN_DAY };
  const day = resolvedDay.day;

  // A pass at an event that takes walk-ins: admitWalkIn handles every case
  // (registered, waitlisted, not registered) under the Event lock.
  if (ctx.event.eventGroupId && allowsWalkIns(ctx.event) && isPassScanCodeShape(token)) {
    const admitted = await admitWalkInInContext(ctx, token, day, false);
    // Not this group's pass: fall through to the ordinary answer below.
    if (admitted.ok || admitted.error !== "No matching ticket found.") return admitted;
  }

  const resolved = await resolveRsvpForTokenInContext(ctx, parsed.data.rawInput);
  if (!resolved.ok) return resolved.code ? { ok: false, error: resolved.error, code: resolved.code } : { ok: false, error: resolved.error };
  const { rsvp } = resolved;
  const gate = gateCheckInForStatus(rsvp.status, false);
  if (!gate.ok) return { ok: false, error: gate.reason, ...(gate.blocked ? {} : { needsForce: true }) };
  const committed = await withMainEntryNote(await commitDeskCheckIn(ctx, rsvp, day, false, "online"), ctx.event, rsvp.passId);
  if (!committed.ok) return committed;
  return { ok: true, data: { ...committed.data!, walkIn: null, placesTaken: null, capacity: ctx.event.capacity } };
}
