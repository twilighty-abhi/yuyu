"use server";

import { EventPermission } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { recordAuditEvent } from "@/lib/audit";
import { createEventCollaboratorToken, hashEventCollaboratorToken } from "@/lib/eventCollaboratorToken";
import { enqueueCollaboratorInvite } from "@/lib/outbox";
import { getRequestOrigin } from "@/lib/publicUrl";
import { startOutboxWorker } from "@/lib/outboxWorker";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { memberStillHolds, retireCollaboratorInvites } from "@/lib/memberInviteCleanup";
import { avoidsReservedEventGrants } from "@/lib/permissionCatalogue";
import { hasRecentAuthentication } from "@/lib/reauth";
import type { ActionResult } from "./org";

const permissions = z
  .array(z.nativeEnum(EventPermission))
  .min(1)
  .max(Object.keys(EventPermission).length)
  .refine((values) => new Set(values).size === values.length, "Each permission can be granted once.")
  // Reserved grants (RESERVED_EVENT_GRANTS; none at the moment) are never assignable.
  .refine(avoidsReservedEventGrants, "That permission is not available yet.");
const targetFields = z.object({ organisationSlug: z.string().min(1), eventId: z.string().min(1).optional(), eventSeriesId: z.string().min(1).optional() });
const target = targetFields.refine((v) => Boolean(v.eventId) !== Boolean(v.eventSeriesId));
/**
 * Judging (docs/HACKATHON.md), volunteer shifts (docs/VOLUNTEER_SHIFTS.md),
 * the sponsor portal (docs/SPONSOR_PORTAL.md), proposal review
 * (docs/SPEAKER_CALL.md) and the speaker portal (docs/SPEAKER_PORTAL.md) are
 * one-off-event only: a series grant can never carry JUDGE,
 * MANAGE_VOLUNTEERS, MANAGE_SPONSORS, REVIEW_PROPOSALS or MANAGE_SPEAKERS.
 */
const EVENT_ONLY_PERMISSIONS: readonly EventPermission[] = [EventPermission.JUDGE, EventPermission.MANAGE_VOLUNTEERS, EventPermission.MANAGE_SPONSORS, EventPermission.REVIEW_PROPOSALS, EventPermission.MANAGE_SPEAKERS];
const judgeOnlyOnEvents = (v: { eventSeriesId?: string; permissions: EventPermission[] }) => !(v.eventSeriesId && v.permissions.some((permission) => EVENT_ONLY_PERMISSIONS.includes(permission)));
const inviteSchema = targetFields
  .extend({ email: z.string().trim().email(), permissions })
  .refine((v) => Boolean(v.eventId) !== Boolean(v.eventSeriesId))
  .refine(judgeOnlyOnEvents);


/** `events.collaborators` (owners and admins; never grantable to a custom role). */
async function requireAdmin(orgSlug: string, userId: string) {
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug } });
  if (!org) return null;
  const membership = await getMembership(userId, org.id);
  return hasOrgPermission(membership, "events.collaborators") ? org : null;
}

type TargetInput = { eventId?: string; eventSeriesId?: string };

/** One collaborator row of this event or series, scoped to the organisation. */
function collaboratorWhere(input: TargetInput & { collaboratorId: string }, organisationId: string) {
  return {
    id: input.collaboratorId,
    ...(input.eventId
      ? { eventId: input.eventId, event: { organisationId } }
      : { eventSeriesId: input.eventSeriesId, series: { organisationId } }),
  };
}

/**
 * Giving, changing or ending a co-organiser's access decides who reaches the
 * event's guests, so, like role changes, it needs a recent sign-in
 * (lib/reauth.ts). The sign-in is checked before any rate-limit budget is
 * spent, so a stale session can't use it up. Changes and removals use the
 * general `action` budget, never the `invite` one, so cleaning up access is
 * never held back by invites.
 */
const COLLABORATOR_REAUTH_ERROR = "For security, sign in again before changing co-organisers' access.";
async function collaboratorChangeRefusal(userId: string, bucket: "action" | "invite" = "action"): Promise<ActionResult | null> {
  if (!(await hasRecentAuthentication())) return { ok: false, error: COLLABORATOR_REAUTH_ERROR, reauthRequired: true };
  if (await isActionRateLimited(bucket, userId)) return { ok: false, error: bucket === "invite" ? "Too many invite requests. Please try again later." : "Too many changes. Please try again later." };
  return null;
}

function collaboratorTarget(input: TargetInput) {
  return input.eventId ? { eventId: input.eventId } : { eventSeriesId: input.eventSeriesId! };
}

export async function createEventCollaboratorInvite(input: unknown): Promise<ActionResult<{ token: string; inviteId: string }>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  const parsed = inviteSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid collaborator invite." };
  const org = await requireAdmin(parsed.data.organisationSlug, session.user.id);
  if (!org) return { ok: false, error: "You do not have permission to invite collaborators." };
  // An invite gives access: a recent sign-in first, then the invite budget.
  const refusal = await collaboratorChangeRefusal(session.user.id, "invite");
  if (refusal) return refusal as ActionResult<{ token: string; inviteId: string }>;
  const exists = parsed.data.eventId
    ? await prisma.event.findFirst({ where: { id: parsed.data.eventId, organisationId: org.id }, select: { id: true, title: true } })
    : await prisma.eventSeries.findFirst({ where: { id: parsed.data.eventSeriesId, organisationId: org.id }, select: { id: true, title: true } });
  if (!exists) return { ok: false, error: "Event not found." };
  const token = createEventCollaboratorToken();
  const origin = await getRequestOrigin();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60_000);
  const inviteTarget = parsed.data.eventId ? { eventId: parsed.data.eventId } : { eventSeriesId: parsed.data.eventSeriesId! };
  const outcome = await prisma.$transaction(async (tx) => {
    // Invites a member created are revoked when they lose `events.collaborators`
    // (lib/core/memberAccessCleanup.ts); read it again under their row lock so
    // one created while they are being removed or demoted cannot outlive that.
    if (!(await memberStillHolds(tx, session.user.id, org.id, "events.collaborators"))) return null;
    // The newest invite for this email and event replaces any earlier unused one.
    const superseded = await retireCollaboratorInvites(tx, inviteTarget, parsed.data.email.toLowerCase());
    const created = await tx.eventCollaboratorInvite.create({ data: {
    ...inviteTarget,
    email: parsed.data.email.toLowerCase(), tokenHash: hashEventCollaboratorToken(token), permissions: parsed.data.permissions,
    createdByUserId: session.user.id, expiresAt,
    } });
    await enqueueCollaboratorInvite(tx, { to: parsed.data.email.toLowerCase(), eventTitle: exists.title, inviteUrl: `${origin}/join/event-collaborator/${token}`, expiresAt: expiresAt.toISOString() });
    return { invite: created, superseded };
  });
  if (!outcome) return { ok: false, error: "You do not have permission to invite collaborators." };
  const { invite, superseded } = outcome;
  await recordAuditEvent({ action: "EVENT_COLLABORATOR_INVITED", actorUserId: session.user.id, organisationId: org.id, targetType: "EventCollaboratorInvite", targetId: invite.id, ...(superseded ? { metadata: { invitesSuperseded: superseded } } : {}) });
  startOutboxWorker();
  revalidatePath(`/dashboard/${org.slug}`);
  if (parsed.data.eventId) revalidatePath(`/dashboard/${org.slug}/event/${parsed.data.eventId}`);
  revalidatePath("/dashboard");
  return { ok: true, data: { token, inviteId: invite.id } };
}

export async function revokeEventCollaborator(input: unknown): Promise<ActionResult> {
  const session = await auth();
  const parsed = target.extend({ collaboratorId: z.string().min(1) }).safeParse(input);
  if (!session?.user?.id || !parsed.success) return { ok: false, error: "Invalid request." };
  const org = await requireAdmin(parsed.data.organisationSlug, session.user.id);
  if (!org) return { ok: false, error: "You do not have permission." };
  const refusal = await collaboratorChangeRefusal(session.user.id);
  if (refusal) return refusal;
  const where = collaboratorWhere(parsed.data, org.id);
  const invitesRevoked = await prisma.$transaction(async (tx) => {
    const collaborator = await tx.eventCollaborator.findFirst({ where, select: { id: true, user: { select: { email: true } } } });
    if (!collaborator) return null;
    const deleted = await tx.eventCollaborator.deleteMany({ where: { id: collaborator.id } });
    if (!deleted.count) return null;
    // An older invite still in their inbox must not hand the access back.
    return retireCollaboratorInvites(tx, collaboratorTarget(parsed.data), collaborator.user.email);
  });
  if (invitesRevoked === null) return { ok: false, error: "Collaborator not found." };
  await recordAuditEvent({ action: "EVENT_COLLABORATOR_REVOKED", actorUserId: session.user.id, organisationId: org.id, targetType: "EventCollaborator", targetId: parsed.data.collaboratorId, metadata: { invitesRevoked } });
  if (parsed.data.eventId) revalidatePath(`/dashboard/${org.slug}/event/${parsed.data.eventId}`);
  revalidatePath("/dashboard");
  return { ok: true };
}

export async function updateEventCollaboratorPermissions(input: unknown): Promise<ActionResult> {
  const session = await auth();
  const parsed = targetFields.extend({ collaboratorId: z.string().min(1), permissions }).refine((v) => Boolean(v.eventId) !== Boolean(v.eventSeriesId)).refine(judgeOnlyOnEvents).safeParse(input);
  if (!session?.user?.id || !parsed.success) return { ok: false, error: "Invalid collaborator permissions." };
  const org = await requireAdmin(parsed.data.organisationSlug, session.user.id);
  if (!org) return { ok: false, error: "You do not have permission." };
  const refusal = await collaboratorChangeRefusal(session.user.id);
  if (refusal) return refusal;
  const where = collaboratorWhere(parsed.data, org.id);
  const invitesRevoked = await prisma.$transaction(async (tx) => {
    const collaborator = await tx.eventCollaborator.findFirst({ where, select: { id: true, user: { select: { email: true } } } });
    if (!collaborator) return null;
    // updatedAt is set explicitly: acceptance refuses invites older than the last change.
    // Whoever sets the grants answers for them from now on (`grantedByUserId`, docs/PERMISSIONS.md).
    if (!(await memberStillHolds(tx, session.user.id, org.id, "events.collaborators"))) return null;
    const updated = await tx.eventCollaborator.updateMany({ where: { id: collaborator.id }, data: { permissions: parsed.data.permissions, grantedByUserId: session.user.id, updatedAt: new Date() } });
    if (!updated.count) return null;
    // An older, broader invite must not silently undo the change.
    return retireCollaboratorInvites(tx, collaboratorTarget(parsed.data), collaborator.user.email);
  });
  if (invitesRevoked === null) return { ok: false, error: "Collaborator not found." };
  await recordAuditEvent({ action: "EVENT_COLLABORATOR_PERMISSIONS_UPDATED", actorUserId: session.user.id, organisationId: org.id, targetType: "EventCollaborator", targetId: parsed.data.collaboratorId, metadata: { permissions: parsed.data.permissions.join(","), invitesRevoked } });
  if (parsed.data.eventId) revalidatePath(`/dashboard/${org.slug}/event/${parsed.data.eventId}`);
  revalidatePath("/dashboard");
  return { ok: true };
}

/** Cancels a pending (unused) co-organiser invite so its emailed link stops working. Organisation admins only. */
export async function cancelEventCollaboratorInvite(input: unknown): Promise<ActionResult> {
  const session = await auth();
  const parsed = target.extend({ inviteId: z.string().min(1) }).safeParse(input);
  if (!session?.user?.id || !parsed.success) return { ok: false, error: "Invalid request." };
  if (await isActionRateLimited("invite", session.user.id)) return { ok: false, error: "Too many invite requests. Please try again later." };
  const org = await requireAdmin(parsed.data.organisationSlug, session.user.id);
  if (!org) return { ok: false, error: "You do not have permission." };
  const deleted = await prisma.eventCollaboratorInvite.deleteMany({
    where: {
      id: parsed.data.inviteId,
      usedAt: null,
      ...(parsed.data.eventId
        ? { eventId: parsed.data.eventId, event: { organisationId: org.id } }
        : { eventSeriesId: parsed.data.eventSeriesId, series: { organisationId: org.id } }),
    },
  });
  if (!deleted.count) return { ok: false, error: "Invite not found or already accepted." };
  await recordAuditEvent({ action: "EVENT_COLLABORATOR_INVITE_CANCELLED", actorUserId: session.user.id, organisationId: org.id, targetType: "EventCollaboratorInvite", targetId: parsed.data.inviteId });
  if (parsed.data.eventId) revalidatePath(`/dashboard/${org.slug}/event/${parsed.data.eventId}`);
  revalidatePath("/dashboard");
  return { ok: true };
}

/**
 * Keep a co-organiser's access after the member who gave it lost
 * `events.collaborators` (removed, left, demoted or account deleted): the
 * confirming owner or admin becomes the recorded giver, so the grant leaves
 * the review list (lib/core/memberAccessCleanup.ts
 * `loadCollaboratorGrantsForReview`). The grants themselves do not change.
 */
export async function confirmEventCollaborator(input: unknown): Promise<ActionResult> {
  const session = await auth();
  const parsed = target.extend({ collaboratorId: z.string().min(1) }).safeParse(input);
  if (!session?.user?.id || !parsed.success) return { ok: false, error: "Invalid request." };
  const userId = session.user.id;
  if (await isActionRateLimited("action", userId)) return { ok: false, error: "Too many attempts. Please try again later." };
  const org = await requireAdmin(parsed.data.organisationSlug, userId);
  if (!org) return { ok: false, error: "You do not have permission." };
  const where = collaboratorWhere(parsed.data, org.id);
  const confirmed = await prisma.$transaction(async (tx) => {
    if (!(await memberStillHolds(tx, userId, org.id, "events.collaborators"))) return false;
    const collaborator = await tx.eventCollaborator.findFirst({ where, select: { id: true } });
    if (!collaborator) return false;
    // `updatedAt` is left alone (the client sets it on every update otherwise): the grants did not change.
    const updated = await tx.$executeRaw`UPDATE "EventCollaborator" SET "grantedByUserId" = ${userId} WHERE "id" = ${collaborator.id}`;
    if (updated !== 1) return false;
    await recordAuditEvent({ action: "EVENT_COLLABORATOR_CONFIRMED", actorUserId: userId, organisationId: org.id, targetType: "EventCollaborator", targetId: collaborator.id, client: tx });
    return true;
  });
  if (!confirmed) return { ok: false, error: "Collaborator not found." };
  revalidatePath(`/dashboard/${org.slug}/members`);
  if (parsed.data.eventId) revalidatePath(`/dashboard/${org.slug}/event/${parsed.data.eventId}`);
  return { ok: true };
}
