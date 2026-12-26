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
import { retireCollaboratorInvites } from "@/lib/memberInviteCleanup";
import { avoidsReservedEventGrants } from "@/lib/permissionCatalogue";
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

function collaboratorTarget(input: TargetInput) {
  return input.eventId ? { eventId: input.eventId } : { eventSeriesId: input.eventSeriesId! };
}

export async function createEventCollaboratorInvite(input: unknown): Promise<ActionResult<{ token: string; inviteId: string }>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  if (await isActionRateLimited("invite", session.user.id)) return { ok: false, error: "Too many invite requests. Please try again later." };
  const parsed = inviteSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid collaborator invite." };
  const org = await requireAdmin(parsed.data.organisationSlug, session.user.id);
  if (!org) return { ok: false, error: "You do not have permission to invite collaborators." };
  const exists = parsed.data.eventId
    ? await prisma.event.findFirst({ where: { id: parsed.data.eventId, organisationId: org.id }, select: { id: true, title: true } })
    : await prisma.eventSeries.findFirst({ where: { id: parsed.data.eventSeriesId, organisationId: org.id }, select: { id: true, title: true } });
  if (!exists) return { ok: false, error: "Event not found." };
  const token = createEventCollaboratorToken();
  const origin = await getRequestOrigin();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60_000);
  const inviteTarget = parsed.data.eventId ? { eventId: parsed.data.eventId } : { eventSeriesId: parsed.data.eventSeriesId! };
  const { invite, superseded } = await prisma.$transaction(async (tx) => {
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
  const where = collaboratorWhere(parsed.data, org.id);
  const invitesRevoked = await prisma.$transaction(async (tx) => {
    const collaborator = await tx.eventCollaborator.findFirst({ where, select: { id: true, user: { select: { email: true } } } });
    if (!collaborator) return null;
    // updatedAt is set explicitly: acceptance refuses invites older than the last change.
    const updated = await tx.eventCollaborator.updateMany({ where: { id: collaborator.id }, data: { permissions: parsed.data.permissions, updatedAt: new Date() } });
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
