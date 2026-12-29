import "server-only";

import { Prisma, RegistrationMode, RsvpStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { isTicketScanCodeShape } from "@/lib/passPaths";
import { dayCheckInSnapshotSchema, dayCheckInSnapshotSelect, restoreDayCheckInsTx, toDayCheckInSnapshot } from "@/lib/dayCheckInSnapshot";
import { prisma } from "@/lib/db";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { canManageRegistrationsFor } from "@/lib/eventAccess";
import { deleteRsvpSchema, manualRsvpSchema, restoreRsvpSchema, updateRsvpRegistrationSchema } from "@/lib/validators";
import type { ActionResult } from "@/app/actions/org";
import { flattenZodErrors } from "@/app/actions/utils";
import { recordAuditEvent } from "@/lib/audit";
import { submitManualGuestRsvpCore } from "@/lib/rsvpCore";
import { findPersonRegistrationTx, validateAndNormalizeAnswers } from "@/lib/rsvpCore";
import { isChildAttendeeKey } from "@/lib/childRegistration";
import { dependentChildrenTx, memberName } from "@/lib/familyUnits";
import { cancelLoadedRsvp, cancellableRsvpInclude, namesList } from "@/lib/core/rsvpCancel";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { hasCapacityToRestoreConfirmedRsvp } from "@/lib/rsvpCapacity";
import { emitTeamWebhooks, promoteOldestWaitlistedUnit, settleTeamAfterMemberLeft, type RegistrationStatusWebhook } from "@/lib/teamUnits";
import { isTeamDeletionSnapshot, restoreTeamDeletionSnapshot, soleMemberTeamSnapshotTx } from "@/lib/core/teams";
import { invalidateJudgingAggregates } from "@/lib/judgingCache";
import { captureSubmissionSnapshotTx, competitionRecordRemovalRefusalTx, organiserCompetitionRefusalTx, restoreSubmissionSnapshotTx, submissionSnapshotSchema, type SubmissionSnapshot } from "@/lib/core/submissionLifecycle";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { markIntegrationRowsDirtyLater } from "@/lib/integrations/dirty";
import { CHECK_IN_LIST_SOURCES, MAX_EVENT_CHECK_IN_LISTS } from "@/lib/checkInLists";
import {
  actorAuditFields,
  actorMayAct,
  forSignedInUser,
  isActorRateLimited,
  missingScope,
  reserveActorNotification,
  resolveActorOrganisation,
  type ActorNotifyOptions,
  type CoreActor,
} from "@/lib/core/actor";

const UNDO_TTL_MS = 5 * 60_000;

/** The edited guest email already holds another registration for this event or date. */
class EmailTakenError extends Error {}

export async function addManualRsvpForUser(
  actorUserId: string | null,
  input: unknown,
): Promise<ActionResult<{ count: number; status: RsvpStatus; rsvpId: string }>> {
  return forSignedInUser(actorUserId, (actor) => addManualRsvpForActor(actor, input));
}

/** API-client actors only: `notify` queues the registration email (lib/core/actor.ts). */
export type ManualRsvpOptions = ActorNotifyOptions;

/**
 * The organiser-side registration (reserveRsvp through
 * `submitManualGuestRsvpCore`): capacity, waitlist, approval, duplicate and
 * event-group rules hold for every actor. An API client needs the
 * registrations:write scope.
 */
export async function addManualRsvpForActor(
  actor: CoreActor,
  input: unknown,
  options: ManualRsvpOptions = {},
): Promise<ActionResult<{ count: number; status: RsvpStatus; rsvpId: string }>> {
  const scopeRefusal = missingScope(actor, "registrations:write");
  if (scopeRefusal) return scopeRefusal;
  if (await isActorRateLimited(actor, "rsvp")) {
    return { ok: false, error: "Too many attendee additions. Please try again shortly." };
  }
  const parsed = manualRsvpSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(parsed.error) };
  }

  const org = await resolveActorOrganisation(actor, parsed.data.organisationSlug);
  if (!org) return { ok: false, error: "Organisation not found." };
  if (!(await actorMayAct(actor, org.id, "registrations:write", (userId) => canManageRegistrationsFor({ userId, organisationId: org.id, eventId: parsed.data.eventId })))) {
    return { ok: false, error: "You do not have permission to add attendees." };
  }

  // Reserved before registering, so concurrent requests cannot overshoot the
  // per-client cap; given back when nothing was registered (and so sent).
  const email = await reserveActorNotification(actor, options);
  if (!email.ok) return email;
  const { notify } = email;

  let result: Awaited<ReturnType<typeof submitManualGuestRsvpCore>>;
  try {
    result = await submitManualGuestRsvpCore(parsed.data, { organisationId: org.id, ...(notify ? {} : { sendConfirmation: false }) });
  } catch (error) {
    await email.release();
    throw error;
  }
  if (!result.ok || !result.data) {
    await email.release();
    return result;
  }

  await recordAuditEvent({
    action: "MANUAL_RSVP_CREATED",
    ...actorAuditFields(actor),
    organisationId: org.id,
    targetType: "RSVP",
    targetId: result.data.rsvpId,
    metadata: { eventId: parsed.data.eventId, status: result.data.status, ...(actor.kind === "apiClient" ? { notify } : {}) },
  });
  revalidateRsvpPaths(org.slug, { eventId: parsed.data.eventId, eventInstanceId: null });
  revalidatePath(`/dashboard/${org.slug}/event/${parsed.data.eventId}/check-in`);
  return { ok: true, data: { count: result.data.count, status: result.data.status, rsvpId: result.data.rsvpId } };
}

/** Crew tickets are added, edited and removed with their crew record only. */
const CREW_REGISTRATION_ERROR = "This person is on the event crew. Manage them from Guests → Crew.";
const STAFF_PASS_ERROR = "This is a sponsor staff pass. Manage it from Event page → Sponsors.";
const SPEAKER_TICKET_ERROR = "This is a speaker ticket. Manage it from Event page → Speakers.";

const cancelRegistrationSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128).optional(),
    eventInstanceId: z.string().trim().min(1).max(128).optional(),
    rsvpId: z.string().trim().min(1).max(128),
    /** As for the guest's own cancellation: a parent's registration needs the whole family confirmed. */
    withChildren: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Boolean(value.eventId) !== Boolean(value.eventInstanceId), { message: "Choose an event or a date.", path: ["eventId"] });

/**
 * Cancel a registration on the guest's behalf, by its id, for an actor who
 * manages the event's registrations: a user with organisation OWNER/ADMIN
 * or the event's MANAGE_REGISTRATIONS grant, or a machine API client with
 * the registrations:manage scope in its own organisation (roadmap 7.1).
 *
 * It is the guest's cancellation (`cancelRsvpForUser`) with the same rules,
 * transaction and webhooks: the place is freed and offered to the waitlist,
 * a declined or checked-in registration stays, a parent's registration
 * needs `withChildren`, an event-group main entry an activity needs stays.
 * It is not the Guests "Remove" (which keeps an Undo for its user); crew
 * tickets are refused here and managed from the crew list. No user
 * dashboard calls it yet: the machine API write routes will.
 */
export async function cancelRegistrationForActor(actor: CoreActor, input: unknown): Promise<ActionResult<{ cancelled: true; children?: number }>> {
  const scopeRefusal = missingScope(actor, "registrations:manage");
  if (scopeRefusal) return scopeRefusal;
  if (await isActorRateLimited(actor, "rsvp")) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = cancelRegistrationSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(parsed.error) };
  }
  const { organisationSlug, eventId, eventInstanceId, rsvpId, withChildren } = parsed.data;

  const org = await resolveActorOrganisation(actor, organisationSlug);
  if (!org) return { ok: false, error: "Organisation not found." };
  if (!(await actorMayAct(actor, org.id, "registrations:manage", (userId) => canManageRegistrationsFor({ userId, organisationId: org.id, eventId, eventInstanceId })))) {
    return { ok: false, error: "You do not have permission to manage attendees." };
  }

  const rsvp = await prisma.rSVP.findFirst({
    where: {
      id: rsvpId,
      ...(eventId ? { eventId, event: { organisationId: org.id } } : { eventInstanceId, eventInstance: { series: { organisationId: org.id } } }),
    },
    include: cancellableRsvpInclude,
  });
  if (!rsvp) return { ok: false, error: "RSVP not found." };
  if (rsvp.isCrew) return { ok: false, error: CREW_REGISTRATION_ERROR };
  // A sponsor staff pass is removed from the sponsor's staff list, which
  // keeps the list and the registration together (as the guest's own cancel
  // and the organiser's registration edit refuse it too).
  if (rsvp.sponsorId) return { ok: false, error: STAFF_PASS_ERROR };
  // A speaker ticket is removed in Event page → Speakers (docs/SPEAKER_PORTAL.md).
  if (rsvp.speakerId) return { ok: false, error: SPEAKER_TICKET_ERROR };

  const cancelled = await cancelLoadedRsvp(rsvp, { withChildren, historyReason: "guest-cancel", byOrganiser: true });
  if (!cancelled.ok) return cancelled;

  await recordAuditEvent({
    action: "RSVP_CANCELLED",
    ...actorAuditFields(actor),
    organisationId: org.id,
    targetType: "RSVP",
    targetId: rsvp.id,
    metadata: { onBehalfOfGuest: true },
  });
  revalidatePath(`/${org.slug}`);
  revalidatePath(`/dashboard/${org.slug}`);
  if (rsvp.event) {
    revalidatePath(`/${org.slug}/${rsvp.event.slug}`);
    revalidatePath(`/dashboard/${org.slug}/event/${rsvp.event.id}`);
  }
  if (rsvp.eventInstanceId) revalidatePath(`/${org.slug}/i/${rsvp.eventInstanceId}`);
  return cancelled;
}


export async function updateRsvpRegistrationForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const session = { user: { id: actorUserId } };
  if (await isActionRateLimited("rsvp", session.user.id)) {
    return { ok: false, error: "Too many attendee edits. Please try again shortly." };
  }
  const parsed = updateRsvpRegistrationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(parsed.error) };

  const org = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug } });
  if (!org) return { ok: false, error: "Organisation not found." };
  if (!(await canManageRegistrationsFor({ userId: session.user.id, organisationId: org.id, eventId: parsed.data.eventId, eventInstanceId: parsed.data.eventInstanceId }))) {
    return { ok: false, error: "You do not have permission to edit registrations." };
  }

  const target = parsed.data.eventId
    ? { eventId: parsed.data.eventId, event: { organisationId: org.id } }
    : { eventInstanceId: parsed.data.eventInstanceId, eventInstance: { series: { organisationId: org.id } } };
  const rsvp = await prisma.rSVP.findFirst({
    where: { id: parsed.data.rsvpId, ...target },
    include: {
      user: { select: { id: true } },
      event: { select: { slug: true, registrationForm: { include: { fields: { orderBy: { sortOrder: "asc" } } } } } },
    },
  });
  if (!rsvp) return { ok: false, error: "RSVP not found." };
  // Crew name and email live on the crew record (docs/CREW.md).
  if (rsvp.isCrew) return { ok: false, error: CREW_REGISTRATION_ERROR };
  // Staff passes live on the sponsor's staff list (docs/SPONSOR_PORTAL.md).
  if (rsvp.sponsorId) return { ok: false, error: STAFF_PASS_ERROR };
  // Speaker tickets live on the speaker portal (docs/SPEAKER_PORTAL.md).
  if (rsvp.speakerId) return { ok: false, error: SPEAKER_TICKET_ERROR };

  // A child a parent registered answers no questions (docs/FEATURES.md,
  // "Registering children"): only the name changes, and no answers are saved.
  const childRow = isChildAttendeeKey(rsvp.attendeeKey);
  const formFields = childRow ? [] : rsvp.event?.registrationForm?.fields ?? [];
  const validated = validateAndNormalizeAnswers({
    fields: formFields.map((field) => ({ ...field, options: field.options })),
    answers: childRow ? {} : (parsed.data.answers as Record<string, unknown>),
  });
  if ("error" in validated) return { ok: false, error: validated.error };

  const guestUpdate = rsvp.userId ? {} : {
    guestName: parsed.data.name?.trim() || rsvp.guestName,
    // A child keeps the parent's email (their tickets go there).
    guestEmail: childRow ? rsvp.guestEmail : parsed.data.guestEmail?.trim().toLowerCase() || rsvp.guestEmail,
  };
  const guestEmail = "guestEmail" in guestUpdate ? guestUpdate.guestEmail : rsvp.guestEmail;
  try {
    await prisma.$transaction(async (tx) => {
      // A new guest email may not belong to someone already registered here,
      // by account or as a guest (one person, one registration; lib/rsvpCore.ts).
      // A child a parent registered shares the parent's email and keeps its own key.
      const child = isChildAttendeeKey(rsvp.attendeeKey);
      if (!rsvp.userId && !rsvp.passId && !child && guestEmail && guestEmail !== rsvp.guestEmail) {
        const target = rsvp.eventId ? { eventId: rsvp.eventId } : { eventInstanceId: rsvp.eventInstanceId! };
        if (rsvp.eventId) await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${rsvp.eventId} FOR UPDATE`;
        else await tx.$queryRaw`SELECT "id" FROM "EventInstance" WHERE "id" = ${rsvp.eventInstanceId} FOR UPDATE`;
        if (await findPersonRegistrationTx(tx, target, { email: guestEmail }, rsvp.id)) throw new EmailTakenError();
      }
      // A parent's new address is the family's: the children's tickets and
      // emails follow it (they share the parent's email by design).
      if (!rsvp.userId && !childRow && "guestEmail" in guestUpdate && guestUpdate.guestEmail && guestUpdate.guestEmail !== rsvp.guestEmail) {
        await tx.rSVP.updateMany({ where: { guardianRsvpId: rsvp.id }, data: { guestEmail: guestUpdate.guestEmail, guardianEmail: guestUpdate.guestEmail } });
      }
      await tx.rSVP.update({
        where: { id: rsvp.id },
        data: {
          ...guestUpdate,
          // A pass registration's key is its pass (docs/EVENT_GROUPS.md): people in
          // one booking share the contact's email, so never rebuild it from email.
          // A child's key is its parent's registration (docs/FEATURES.md, "Registering children").
          ...(rsvp.userId || rsvp.passId || child ? {} : { attendeeKey: `guest:${guestEmail}` }),
        },
      });
      if (!childRow) await tx.rsvpAnswer.deleteMany({ where: { rsvpId: rsvp.id } });
      if (validated.rows.length > 0) {
        await tx.rsvpAnswer.createMany({
          data: validated.rows.map((row) => ({
            rsvpId: rsvp.id,
            fieldId: row.fieldId,
            valueText: row.valueText ?? null,
            valueBool: row.valueBool ?? null,
            valueNumber: row.valueNumber ?? null,
            valueDate: row.valueDate ?? null,
          })),
        });
      }
    });
  } catch (error) {
    if (error instanceof EmailTakenError || (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "P2002")) {
      return { ok: false, error: "This email is already registered for this event." };
    }
    console.error("[rsvp] registration update failed");
    return { ok: false, error: "Could not update the registration." };
  }

  // A guest's name is a solo entrant's name in the organiser judging tables (lib/judgingCache.ts).
  if (rsvp.eventId && "guestName" in guestUpdate && guestUpdate.guestName !== rsvp.guestName) await invalidateJudgingAggregates(rsvp.eventId);
  // Integration syncs (docs/INTEGRATIONS.md): the edited name, email and answers;
  // children follow a parent's new email.
  markIntegrationRowsDirtyLater([rsvp.id], { withChildren: true });
  await recordAuditEvent({ action: "RSVP_REGISTRATION_UPDATED", actorUserId: session.user.id, organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
  revalidateRsvpPaths(org.slug, { eventId: rsvp.eventId, eventInstanceId: rsvp.eventInstanceId, eventSlug: rsvp.event?.slug });
  return { ok: true };
}

const ticketScanCodeSchema = z.string().refine(isTicketScanCodeShape);

/** A child removed with their parent: restored with the parent, pointing at the restored parent. */
const childSnapshotSchema = z.object({
  guestEmail: z.string().email().nullable(),
  guestName: z.string().max(200).nullable(),
  status: z.nativeEnum(RsvpStatus),
  attendeeKey: z.string().min(1).max(512),
  checkInToken: z.string().min(8).max(256),
  /** The check-in code in the QR, restored so a printed or saved QR still works; optional for older snapshots. */
  scanCode: ticketScanCodeSchema.optional(),
  checkedInAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  passId: z.string().min(1).max(128).nullable().optional(),
  guardianName: z.string().max(200).nullable().optional(),
  guardianEmail: z.string().email().nullable().optional(),
  guardianConsentAt: z.string().datetime().nullable().optional(),
  guardianConsentVersion: z.string().max(40).nullable().optional(),
  /** The child's own check-ins, restored with them. */
  dayCheckIns: dayCheckInSnapshotSchema,
  listCheckIns: z.array(z.object({
    listId: z.string().min(1).max(128),
    checkedInAt: z.string().datetime(),
    source: z.enum(CHECK_IN_LIST_SOURCES),
  })).max(MAX_EVENT_CHECK_IN_LISTS).optional(),
});

const snapshotSchema = z.object({
  eventId: z.string().min(1).nullable(),
  eventInstanceId: z.string().min(1).nullable(),
  userId: z.string().min(1).nullable(),
  guestEmail: z.string().email().nullable(),
  guestName: z.string().max(200).nullable(),
  status: z.nativeEnum(RsvpStatus),
  attendeeKey: z.string().min(1).max(512),
  checkInToken: z.string().min(8).max(256),
  /** The check-in code in the QR, restored so a printed or saved QR still works; optional for older snapshots. */
  scanCode: ticketScanCodeSchema.optional(),
  checkedInAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  /** Team the RSVP belonged to (TEAM events); restored into it only if it still exists with room. */
  teamId: z.string().min(1).max(128).nullable().optional(),
  /** Event-group pass the RSVP belonged to; restored only onto that same pass (docs/EVENT_GROUPS.md). */
  passId: z.string().min(1).max(128).nullable().optional(),
  /** Added at the door (docs/EVENT_GROUPS.md, "Walk-in entry"); optional for older snapshots. */
  isWalkIn: z.boolean().optional(),
  /** Registered through the door registration link (docs/FEATURES.md, "On-the-spot registration"). */
  registeredAtDoor: z.boolean().optional(),
  answers: z.array(z.object({
    fieldId: z.string().min(1),
    valueText: z.string().nullable(),
    valueBool: z.boolean().nullable(),
    valueNumber: z.number().finite().nullable(),
    valueDate: z.string().datetime().nullable(),
  })).max(200),
  /** A solo registrant's project and its judging record (docs/HACKATHON.md), recreated on undo. */
  submission: submissionSnapshotSchema.nullable().optional(),
  /** Per-day entry check-ins (docs/DAILY_CHECK_IN.md); optional for older snapshots. */
  dayCheckIns: dayCheckInSnapshotSchema,
  /** Custom check-in list records, restored for lists that still belong to the event. */
  listCheckIns: z.array(z.object({
    listId: z.string().min(1).max(128),
    checkedInAt: z.string().datetime(),
    source: z.enum(CHECK_IN_LIST_SOURCES),
  })).max(MAX_EVENT_CHECK_IN_LISTS).optional(),
  /** A child's parent and consent record (docs/FEATURES.md, "Registering children"). */
  guardianName: z.string().max(200).nullable().optional(),
  guardianEmail: z.string().email().nullable().optional(),
  guardianConsentAt: z.string().datetime().nullable().optional(),
  guardianConsentVersion: z.string().max(40).nullable().optional(),
  /** The parent registration of a child removed on their own. */
  guardianRsvpId: z.string().min(1).max(128).nullable().optional(),
  /** The children removed together with this parent's registration. */
  children: z.array(childSnapshotSchema).max(20).optional(),
}).refine(
  (value) => Boolean(value.eventId) !== Boolean(value.eventInstanceId),
  { message: "Invalid RSVP target." },
);

function revalidateRsvpPaths(orgSlug: string, target: { eventId: string | null; eventInstanceId: string | null; eventSlug?: string }) {
  revalidatePath(`/${orgSlug}`);
  revalidatePath(`/dashboard/${orgSlug}`);
  if (target.eventId) {
    revalidatePath(`/dashboard/${orgSlug}/event/${target.eventId}`);
    if (target.eventSlug) revalidatePath(`/${orgSlug}/${target.eventSlug}`);
  }
  if (target.eventInstanceId) revalidatePath(`/${orgSlug}/i/${target.eventInstanceId}`);
}

export async function deleteRsvpForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ undoId: string }>> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const session = { user: { id: actorUserId } };
  if (await isActionRateLimited("rsvp", session.user.id)) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = deleteRsvpSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(parsed.error) };
  }

  const { organisationSlug, eventId, eventInstanceId, rsvpId } = parsed.data;
  const org = await prisma.organisation.findUnique({ where: { slug: organisationSlug } });
  if (!org) return { ok: false, error: "Organisation not found." };
  if (!(await canManageRegistrationsFor({ userId: session.user.id, organisationId: org.id, eventId, eventInstanceId }))) {
    return { ok: false, error: "You do not have permission to manage attendees." };
  }

  const rsvp = await prisma.rSVP.findFirst({
    where: {
      id: rsvpId,
      ...(eventId ? { eventId, event: { organisationId: org.id } } : { eventInstanceId, eventInstance: { series: { organisationId: org.id } } }),
    },
    include: {
      answers: true,
      event: { select: { slug: true, registrationMode: true } },
      checkInListRecords: { select: { listId: true, checkedInAt: true, source: true } },
      dayCheckIns: dayCheckInSnapshotSelect,
    },
  });
  if (!rsvp) return { ok: false, error: "RSVP not found." };
  if (rsvp.isCrew) return { ok: false, error: CREW_REGISTRATION_ERROR };
  // Staff passes live on the sponsor's staff list (docs/SPONSOR_PORTAL.md).
  if (rsvp.sponsorId) return { ok: false, error: STAFF_PASS_ERROR };
  // Speaker tickets live on the speaker portal (docs/SPEAKER_PORTAL.md).
  if (rsvp.speakerId) return { ok: false, error: SPEAKER_TICKET_ERROR };
  const teamEvent = rsvp.eventId && rsvp.event?.registrationMode === RegistrationMode.TEAM ? rsvp.eventId : null;

  const snapshot: Record<string, unknown> & { teamId?: string | null; submission?: SubmissionSnapshot | null; children?: unknown[] } = {
    eventId: rsvp.eventId,
    eventInstanceId: rsvp.eventInstanceId,
    userId: rsvp.userId,
    guestEmail: rsvp.guestEmail,
    guestName: rsvp.guestName,
    status: rsvp.status,
    attendeeKey: rsvp.attendeeKey,
    checkInToken: rsvp.checkInToken,
    scanCode: rsvp.scanCode,
    checkedInAt: rsvp.checkedInAt?.toISOString() ?? null,
    createdAt: rsvp.createdAt.toISOString(),
    ...(teamEvent ? { teamId: rsvp.teamId } : {}),
    ...(rsvp.passId ? { passId: rsvp.passId } : {}),
    ...(rsvp.isWalkIn ? { isWalkIn: true } : {}),
    ...(rsvp.registeredAtDoor ? { registeredAtDoor: true } : {}),
    ...(rsvp.guardianEmail ? { guardianName: rsvp.guardianName, guardianEmail: rsvp.guardianEmail, guardianConsentAt: rsvp.guardianConsentAt?.toISOString() ?? null, guardianConsentVersion: rsvp.guardianConsentVersion } : {}),
    // A child removed on their own: Undo links them to their parent again (if the parent is still registered here).
    ...(rsvp.guardianRsvpId ? { guardianRsvpId: rsvp.guardianRsvpId } : {}),
    answers: rsvp.answers.map((answer) => ({
      fieldId: answer.fieldId,
      valueText: answer.valueText,
      valueBool: answer.valueBool,
      valueNumber: answer.valueNumber,
      valueDate: answer.valueDate?.toISOString() ?? null,
    })),
    listCheckIns: rsvp.checkInListRecords.map((record) => ({
      listId: record.listId,
      checkedInAt: record.checkedInAt.toISOString(),
      source: record.source,
    })),
    ...(rsvp.dayCheckIns.length ? { dayCheckIns: toDayCheckInSnapshot(rsvp.dayCheckIns) } : {}),
  };

  const promotedWebhooks: RegistrationStatusWebhook[] = [];
  const removedChildren: Array<{ id: string; status: RsvpStatus; guestName: string | null; createdAt: Date; checkedInAt: Date | null }> = [];
  const undo = await prisma.$transaction(async (tx) => {
    await setRsvpChangeReason(tx, "organiser-remove");
    // TEAM events: take the shared Event lock and re-read the team under it,
    // so leadership passes on or an emptied team is deleted (freeing its unit).
    let teamId: string | null = null;
    let payload: Prisma.InputJsonValue = snapshot as Prisma.InputJsonValue;
    if (teamEvent) {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${teamEvent} FOR UPDATE`;
      const current = await tx.rSVP.findUnique({ where: { id: rsvp.id }, select: { teamId: true } });
      teamId = current?.teamId ?? null;
      snapshot.teamId = teamId;
      // The last member's delete also deletes the emptied team, so a member
      // snapshot could never be restored into it. Keep the whole team instead.
      const teamSnapshot = teamId ? await soleMemberTeamSnapshotTx(tx, { teamId, eventId: teamEvent, rsvpId: rsvp.id }) : null;
      if (teamSnapshot) payload = teamSnapshot as Prisma.InputJsonValue;
    } else if (rsvp.eventId) {
      // Same lock order as entrant submission writes (Event, then RSVP).
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${rsvp.eventId} FOR UPDATE`;
    }
    // Removing a solo entrant, or a team's last member, deletes a project that
    // may be part of the competition (with its scores and award places): once
    // judging has started, that needs judging management, not only this
    // check (lib/core/submissionLifecycle.ts).
    if (rsvp.eventId) {
      const entryLocked = (await competitionRecordRemovalRefusalTx(tx, { eventId: rsvp.eventId, teamId, rsvpId: rsvp.id, leavingRsvpId: rsvp.id })) !== null;
      const judging = await organiserCompetitionRefusalTx(tx, { actorUserId: session.user.id, organisationId: org.id, entryLocked });
      if (judging) return { refusal: judging, code: undefined };
    }
    // A parent's registration takes the children registered with it along,
    // once the organiser has confirmed it; Undo brings the family back.
    const children = teamEvent ? [] : await dependentChildrenTx(tx, rsvp.id);
    if (children.length > 0) {
      if (!parsed.data.withChildren) return { refusal: familyRemoveMessage(children.map(memberName)), code: "HAS_CHILDREN" as const };
      const checkIns = new Map((await tx.rSVP.findMany({
        where: { id: { in: children.map((child) => child.id) } },
        select: { id: true, dayCheckIns: dayCheckInSnapshotSelect, checkInListRecords: { select: { listId: true, checkedInAt: true, source: true } } },
      })).map((row) => [row.id, row]));
      snapshot.children = children.map((child) => ({
        guestEmail: child.guestEmail,
        guestName: child.guestName,
        status: child.status,
        attendeeKey: child.attendeeKey,
        checkInToken: child.checkInToken,
        scanCode: child.scanCode,
        checkedInAt: child.checkedInAt?.toISOString() ?? null,
        createdAt: child.createdAt.toISOString(),
        ...(child.passId ? { passId: child.passId } : {}),
        guardianName: child.guardianName,
        guardianEmail: child.guardianEmail,
        guardianConsentAt: child.guardianConsentAt?.toISOString() ?? null,
        guardianConsentVersion: child.guardianConsentVersion,
        ...(checkIns.get(child.id)?.dayCheckIns.length ? { dayCheckIns: toDayCheckInSnapshot(checkIns.get(child.id)!.dayCheckIns) } : {}),
        listCheckIns: (checkIns.get(child.id)?.checkInListRecords ?? []).map((record) => ({ listId: record.listId, checkedInAt: record.checkedInAt.toISOString(), source: record.source })),
      }));
      payload = snapshot as Prisma.InputJsonValue;
    }
    // A solo registration's project (and its scores) cascades with the RSVP;
    // keep it in the undo snapshot so restoring brings it back.
    if (rsvp.eventId && !teamId) {
      snapshot.submission = await captureSubmissionSnapshotTx(tx, { eventId: rsvp.eventId, rsvpId: rsvp.id });
      payload = snapshot as Prisma.InputJsonValue;
    }
    // Keep the short-lived undo table bounded even when no scheduled cleanup is
    // configured. Expired snapshots are never eligible for restoration.
    await tx.rsvpDeletionUndo.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    const created = await tx.rsvpDeletionUndo.create({
      data: {
        organisationId: org.id,
        deletedByUserId: session.user.id,
        payload,
        expiresAt: new Date(Date.now() + UNDO_TTL_MS),
      },
      select: { id: true },
    });
    for (const child of children) {
      await tx.rSVP.delete({ where: { id: child.id } });
      removedChildren.push({ id: child.id, status: child.status, guestName: child.guestName, createdAt: child.createdAt, checkedInAt: child.checkedInAt });
    }
    await tx.rSVP.delete({ where: { id: rsvp.id } });
    if (teamEvent && teamId) {
      const settled = await settleTeamAfterMemberLeft(tx, { teamId, eventId: teamEvent, leftRsvpId: rsvp.id });
      if (settled.freedConfirmedUnit) {
        const event = await tx.event.findUnique({ where: { id: teamEvent }, select: { id: true, title: true, capacity: true, privacyType: true } });
        const promoted = event ? await promoteOldestWaitlistedUnit(tx, event) : null;
        if (promoted) promotedWebhooks.push(...promoted.webhooks);
      }
    }
    return created;
  });
  if ("refusal" in undo) return undo.code ? { ok: false, error: undo.refusal, code: undo.code } : { ok: false, error: undo.refusal };

  for (const child of removedChildren) {
    emitWebhookEvent({
      type: "registration.status_changed",
      rsvpId: child.id,
      status: "REMOVED",
      previousStatus: child.status,
      snapshot: { id: child.id, eventId: rsvp.eventId, eventInstanceId: rsvp.eventInstanceId, userId: null, guestName: child.guestName, createdAt: child.createdAt, checkedInAt: child.checkedInAt },
    });
  }
  emitWebhookEvent({
    type: "registration.status_changed",
    rsvpId: rsvp.id,
    status: "REMOVED",
    previousStatus: rsvp.status,
    snapshot: { id: rsvp.id, eventId: rsvp.eventId, eventInstanceId: rsvp.eventInstanceId, userId: rsvp.userId, guestName: rsvp.guestName, createdAt: rsvp.createdAt, checkedInAt: rsvp.checkedInAt },
  });
  emitTeamWebhooks(promotedWebhooks);
  await recordAuditEvent({ action: "RSVP_DELETED", actorUserId: session.user.id, organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });

  revalidateRsvpPaths(org.slug, { eventId: rsvp.eventId, eventInstanceId: rsvp.eventInstanceId, eventSlug: rsvp.event?.slug });
  return { ok: true, data: { undoId: undo.id } };
}

class FamilyRestoreRefused extends Error {}

export function familyRemoveMessage(names: readonly string[]): string {
  return `Removing this registration also removes ${namesList(names)}, registered with it. Confirm to remove the whole family.`;
}

/** Restore only a short-lived snapshot created by this server for this organiser. */
export async function restoreRsvpForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ restoredWithoutParent: true } | undefined>> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const session = { user: { id: actorUserId } };
  if (await isActionRateLimited("rsvp", session.user.id)) return { ok: false, error: "Too many attendee updates. Try again shortly." };
  const parsed = restoreRsvpSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid restore request." };

  const org = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug } });
  if (!org) return { ok: false, error: "Organisation not found." };

  const undo = await prisma.rsvpDeletionUndo.findFirst({
    where: {
      id: parsed.data.undoId,
      organisationId: org.id,
      deletedByUserId: session.user.id,
      expiresAt: { gt: new Date() },
    },
  });
  if (!undo) return { ok: false, error: "This undo has expired or is unavailable." };
  if (isTeamDeletionSnapshot(undo.payload)) {
    // Same re-check as a single RSVP restore, against the snapshot's event.
    const teamEventId = (undo.payload as { eventId?: unknown }).eventId;
    if (typeof teamEventId !== "string" || !(await canManageRegistrationsFor({ userId: session.user.id, organisationId: org.id, eventId: teamEventId }))) {
      return { ok: false, error: "You do not have permission to restore RSVPs." };
    }
    const restoredTeam = await restoreTeamDeletionSnapshot(undo, org.id);
    if (!restoredTeam.ok || !restoredTeam.data) return restoredTeam.ok ? { ok: false, error: "Could not restore the team." } : restoredTeam;
    revalidateRsvpPaths(org.slug, { eventId: restoredTeam.data.eventId, eventInstanceId: null, eventSlug: restoredTeam.data.eventSlug });
    await recordAuditEvent({ action: "TEAM_RESTORED", actorUserId: session.user.id, organisationId: org.id, targetType: "Team", targetId: restoredTeam.data.teamId });
    return { ok: true };
  }
  const snapshot = snapshotSchema.safeParse(undo.payload);
  if (!snapshot.success) return { ok: false, error: "Could not restore this RSVP safely." };
  // Re-checked against the snapshot's own event or occurrence: the undo row is
  // the deleter's, but their access may have changed since.
  if (!(await canManageRegistrationsFor({ userId: session.user.id, organisationId: org.id, eventId: snapshot.data.eventId, eventInstanceId: snapshot.data.eventInstanceId }))) {
    return { ok: false, error: "You do not have permission to restore RSVPs." };
  }

  const targetExists = snapshot.data.eventId
    ? await prisma.event.findFirst({ where: { id: snapshot.data.eventId, organisationId: org.id }, select: { id: true, slug: true } })
    : await prisma.eventInstance.findFirst({ where: { id: snapshot.data.eventInstanceId!, series: { organisationId: org.id } }, select: { id: true } });
  if (!targetExists) return { ok: false, error: "The original event no longer exists." };

  let restoredId: string;
  let restoredAlone = false;
  let refusal = "This RSVP cannot be restored because the event is now at capacity.";
  try {
    const restored = await prisma.$transaction(async (tx) => {
      await setRsvpChangeReason(tx, "restore");
      let status = snapshot.data.status;
      let teamId: string | null = null;
      if (snapshot.data.eventId) {
        // An event that joined an event group since the delete registers only
        // through the group (docs/EVENT_GROUPS.md); same lock as joining.
        await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${snapshot.data.eventId} FOR UPDATE`;
        const grouped = await tx.event.findUnique({ where: { id: snapshot.data.eventId }, select: { eventGroupId: true } });
        const passId = snapshot.data.passId ?? null;
        if (grouped?.eventGroupId) {
          // Only a registration made with a pass of this same group comes back,
          // onto that pass, and only if the pass has no registration here now.
          const pass = passId ? await tx.pass.findUnique({ where: { id: passId }, select: { eventGroupId: true } }) : null;
          if (!passId || !pass || pass.eventGroupId !== grouped.eventGroupId) {
            refusal = "This RSVP cannot be restored because the event is now part of an event group.";
            return null;
          }
          if (await tx.rSVP.findUnique({ where: { eventId_passId: { eventId: snapshot.data.eventId, passId } }, select: { id: true } })) {
            refusal = "This RSVP cannot be restored because the pass is already registered for this event.";
            return null;
          }
        } else if (passId) {
          refusal = "This RSVP cannot be restored because the event is no longer part of its event group.";
          return null;
        }
      }
      if (snapshot.data.teamId && snapshot.data.eventId) {
        // A team member goes back into their team (taking its current status)
        // only if it still exists with room; joining never uses a unit.
        await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${snapshot.data.eventId} FOR UPDATE`;
        const team = await tx.team.findFirst({
          where: { id: snapshot.data.teamId, eventId: snapshot.data.eventId },
          select: { id: true, status: true, _count: { select: { members: true } }, event: { select: { teamMaxSize: true } } },
        });
        if (!team || team.status === RsvpStatus.REJECTED || team.event.teamMaxSize == null || team._count.members >= team.event.teamMaxSize) {
          refusal = "This RSVP cannot be restored because its team no longer exists or is full.";
          return null;
        }
        status = team.status;
        teamId = team.id;
      } else {
        // A family comes back whole or not at all.
        const places = [snapshot.data.status, ...(snapshot.data.children ?? []).map((child) => child.status)].filter((status) => status === RsvpStatus.CONFIRMED).length;
        const target = snapshot.data.eventId ? { eventId: snapshot.data.eventId } : { eventInstanceId: snapshot.data.eventInstanceId! };
        if (places > 0 && !(await hasCapacityToRestoreConfirmedRsvp(tx, target, { walkIn: restoresWalkIn(snapshot.data), places }))) return null;
      }
      // A child removed alone goes back under their parent when the parent is
      // still registered for this event; otherwise they come back on their own,
      // keeping the parent's name, email and consent recorded on the child.
      const parentLink = snapshot.data.guardianRsvpId && snapshot.data.eventId
        ? await tx.rSVP.findFirst({ where: { id: snapshot.data.guardianRsvpId, eventId: snapshot.data.eventId }, select: { id: true } })
        : null;
      if (snapshot.data.guardianRsvpId && !parentLink) restoredAlone = true;
      const created = await tx.rSVP.create({
        data: {
          eventId: snapshot.data.eventId,
          eventInstanceId: snapshot.data.eventInstanceId,
          userId: snapshot.data.userId,
          ...(parentLink ? { guardianRsvpId: parentLink.id } : {}),
          guestEmail: snapshot.data.guestEmail,
          guestName: snapshot.data.guestName,
          status,
          ...(teamId ? { teamId } : {}),
          ...(snapshot.data.passId ? { passId: snapshot.data.passId } : {}),
          ...(restoresWalkIn(snapshot.data) ? { isWalkIn: true, ...(snapshot.data.registeredAtDoor && !snapshot.data.passId ? { registeredAtDoor: true } : {}) } : {}),
          attendeeKey: snapshot.data.attendeeKey,
          checkInToken: snapshot.data.checkInToken,
          ...(snapshot.data.scanCode ? { scanCode: snapshot.data.scanCode } : {}),
          checkedInAt: snapshot.data.checkedInAt ? new Date(snapshot.data.checkedInAt) : null,
          createdAt: new Date(snapshot.data.createdAt),
          ...(snapshot.data.guardianEmail ? {
            guardianName: snapshot.data.guardianName ?? null,
            guardianEmail: snapshot.data.guardianEmail,
            guardianConsentAt: snapshot.data.guardianConsentAt ? new Date(snapshot.data.guardianConsentAt) : null,
            guardianConsentVersion: snapshot.data.guardianConsentVersion ?? null,
          } : {}),
          answers: { create: snapshot.data.answers.map((answer) => ({
            fieldId: answer.fieldId,
            valueText: answer.valueText,
            valueBool: answer.valueBool,
            valueNumber: answer.valueNumber,
            valueDate: answer.valueDate ? new Date(answer.valueDate) : null,
          })) },
        },
      });
      if (snapshot.data.submission && snapshot.data.eventId && !teamId) {
        await restoreSubmissionSnapshotTx(tx, snapshot.data.submission, { eventId: snapshot.data.eventId, rsvpId: created.id });
      }
      if (snapshot.data.eventId) {
        await restoreDayCheckInsTx(tx, [{ rsvpId: created.id, eventId: snapshot.data.eventId, snapshot: snapshot.data.dayCheckIns }]);
      }
      const listCheckIns = snapshot.data.listCheckIns ?? [];
      if (snapshot.data.eventId && listCheckIns.length > 0) {
        // Only lists that still exist on the same event; history is not rewritten.
        const lists = await tx.checkInList.findMany({ where: { eventId: snapshot.data.eventId, id: { in: listCheckIns.map((entry) => entry.listId) } }, select: { id: true } });
        const live = new Set(lists.map((list) => list.id));
        await tx.checkInListRecord.createMany({
          data: listCheckIns.filter((entry) => live.has(entry.listId)).map((entry) => ({
            listId: entry.listId,
            rsvpId: created.id,
            source: entry.source,
            checkedInAt: new Date(entry.checkedInAt),
          })),
          skipDuplicates: true,
        });
      }
      const restoredChildren: Array<{ id: string; status: RsvpStatus }> = [];
      for (const child of snapshot.data.children ?? []) {
        if (child.passId && snapshot.data.eventId && (await tx.rSVP.findUnique({ where: { eventId_passId: { eventId: snapshot.data.eventId, passId: child.passId } }, select: { id: true } }))) {
          refusal = "This family cannot be restored because a child is registered for this event again.";
          throw new FamilyRestoreRefused();
        }
        restoredChildren.push(await tx.rSVP.create({
          data: {
            eventId: snapshot.data.eventId,
            eventInstanceId: snapshot.data.eventInstanceId,
            userId: null,
            guestEmail: child.guestEmail,
            guestName: child.guestName,
            status: child.status,
            attendeeKey: child.attendeeKey,
            checkInToken: child.checkInToken,
            ...(child.scanCode ? { scanCode: child.scanCode } : {}),
            checkedInAt: child.checkedInAt ? new Date(child.checkedInAt) : null,
            createdAt: new Date(child.createdAt),
            ...(child.passId ? { passId: child.passId } : { guardianRsvpId: created.id }),
            ...(child.guardianEmail ? {
              guardianName: child.guardianName ?? null,
              guardianEmail: child.guardianEmail,
              guardianConsentAt: child.guardianConsentAt ? new Date(child.guardianConsentAt) : null,
              guardianConsentVersion: child.guardianConsentVersion ?? null,
            } : {}),
          },
          select: { id: true, status: true },
        }));
        const restoredChild = restoredChildren.at(-1)!;
        if (snapshot.data.eventId) await restoreDayCheckInsTx(tx, [{ rsvpId: restoredChild.id, eventId: snapshot.data.eventId, snapshot: child.dayCheckIns }]);
        if (snapshot.data.eventId && child.listCheckIns?.length) {
          const lists = await tx.checkInList.findMany({ where: { eventId: snapshot.data.eventId, id: { in: child.listCheckIns.map((entry) => entry.listId) } }, select: { id: true } });
          const live = new Set(lists.map((list) => list.id));
          await tx.checkInListRecord.createMany({
            data: child.listCheckIns.filter((entry) => live.has(entry.listId)).map((entry) => ({ listId: entry.listId, rsvpId: restoredChild.id, source: entry.source, checkedInAt: new Date(entry.checkedInAt) })),
            skipDuplicates: true,
          });
        }
      }
      await tx.rsvpDeletionUndo.delete({ where: { id: undo.id } });
      return { ...created, restoredChildren };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch((error: unknown) => {
      if (error instanceof FamilyRestoreRefused) return null;
      throw error;
    });
    if (!restored) return { ok: false, error: refusal };
    restoredId = restored.id;
    emitWebhookEvent({ type: "registration.status_changed", rsvpId: restored.id, status: restored.status, previousStatus: "REMOVED" });
    for (const child of restored.restoredChildren) emitWebhookEvent({ type: "registration.status_changed", rsvpId: child.id, status: child.status, previousStatus: "REMOVED" });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "P2002") {
      return { ok: false, error: "This RSVP can no longer be restored because a conflicting registration exists." };
    }
    console.error("[rsvp] restore failed");
    return { ok: false, error: "Could not restore the RSVP." };
  }

  const eventSlug = snapshot.data.eventId && "slug" in targetExists
    ? String(targetExists.slug)
    : undefined;
  revalidateRsvpPaths(org.slug, {
    eventId: snapshot.data.eventId,
    eventInstanceId: snapshot.data.eventInstanceId,
    eventSlug,
  });
  await recordAuditEvent({ action: "RSVP_RESTORED", actorUserId: session.user.id, organisationId: org.id, targetType: "RSVP", targetId: restoredId });
  // The parent is no longer registered: the child came back on their own (the UI says so).
  return restoredAlone ? { ok: true, data: { restoredWithoutParent: true } } : { ok: true };
}

/**
 * Whether Undo restores a removed registration as a walk-in: a pass walk-in
 * (docs/EVENT_GROUPS.md) or, outside a group, an event walk-in that isn't a
 * child (the RSVP_walk_in_shape CHECK).
 */
function restoresWalkIn(data: { isWalkIn?: boolean; passId?: string | null; eventId?: string | null; guardianRsvpId?: string | null }): boolean {
  if (!data.isWalkIn) return false;
  return Boolean(data.passId) || (Boolean(data.eventId) && !data.guardianRsvpId);
}
