"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { getMembership, hasOrgPermission, isUserEmailVerified, type OrgPermission } from "@/lib/permissions";
import { hasRecentAuthentication } from "@/lib/reauth";
import {
  addEventToGroup,
  createEventGroup,
  deleteEventGroup,
  deleteGroupField,
  removeEventFromGroup,
  reorderGroupFields,
  setEventGroupPublished,
  setEventGroupRole,
  updateEventGroup,
  upsertGroupField,
  type GroupResult,
  type OrganiserGroupContext,
} from "@/lib/core/eventGroups";
import { removeGroupPersonalData, type RemovedPersonalData } from "@/lib/core/groupPersonalData";

/*
 * Event groups (docs/EVENT_GROUPS.md). Organisation OWNER/ADMIN only, like
 * creating events; event collaborators and members can't manage groups.
 * Business rules live in lib/core/eventGroups.ts.
 */

const orgSchema = z.object({ organisationSlug: z.string().trim().min(1).max(128) });
const groupSchema = orgSchema.extend({ groupId: z.string().trim().min(1).max(64) });
const groupEventSchema = groupSchema.extend({ eventId: z.string().trim().min(1).max(64) });

type Gate = { ok: true; ctx: OrganiserGroupContext; orgSlug: string } | { ok: false; error: string; reauthRequired?: boolean };

/**
 * Every group action needs `events.manage`; creating also needs `events.create`, publishing `events.publish`.
 * With `recentSignIn`, the permission and a recent sign-in are checked before the rate limit, so a
 * refused or stale caller spends no budget.
 */
async function gate(organisationSlug: string, bucket: "action" | "create" = "action", also?: OrgPermission, recentSignIn?: string): Promise<Gate> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return { ok: false, error: "You must be signed in." };
  if (!recentSignIn && (await isActionRateLimited(bucket, userId))) return { ok: false, error: "Too many changes. Try again shortly." };
  const organisation = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true, slug: true } });
  if (!organisation) return { ok: false, error: "Organisation not found." };
  const membership = await getMembership(userId, organisation.id);
  if (!hasOrgPermission(membership, "events.manage") || (also && !hasOrgPermission(membership, also))) {
    return { ok: false, error: "You do not have permission to manage event groups." };
  }
  if (recentSignIn) {
    if (!(await hasRecentAuthentication())) return { ok: false, error: recentSignIn, reauthRequired: true };
    if (await isActionRateLimited(bucket, userId)) return { ok: false, error: "Too many changes. Try again shortly." };
  }
  return { ok: true, ctx: { organisationId: organisation.id, actorUserId: userId }, orgSlug: organisation.slug };
}

function revalidateGroup(orgSlug: string, groupId?: string, eventId?: string) {
  revalidatePath(`/dashboard/${orgSlug}`);
  revalidatePath(`/dashboard/${orgSlug}/groups`);
  if (groupId) revalidatePath(`/dashboard/${orgSlug}/groups/${groupId}`);
  if (eventId) revalidatePath(`/dashboard/${orgSlug}/event/${eventId}`, "layout");
}

const invalid = { ok: false as const, error: "Invalid input." };

/** The submitted fields without the routing keys, for the core's own strict schema. */
function payload(data: Record<string, unknown>, ...omit: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([key]) => key !== "organisationSlug" && !omit.includes(key)));
}

export async function createEventGroupAction(input: unknown): Promise<GroupResult<{ id: string; slug: string }>> {
  const parsed = orgSchema.passthrough().safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug, "create", "events.create");
  if (!access.ok) return access;
  if (!(await isUserEmailVerified(access.ctx.actorUserId))) return { ok: false, error: "Verify your email before creating an event group." };
  const result = await createEventGroup(access.ctx, payload(parsed.data));
  if (result.ok) revalidateGroup(access.orgSlug, result.data.id);
  return result;
}

export async function updateEventGroupAction(input: unknown): Promise<GroupResult> {
  const parsed = groupSchema.passthrough().safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug);
  if (!access.ok) return access;
  const groupId = parsed.data.groupId;
  const result = await updateEventGroup(access.ctx, groupId, payload(parsed.data, "groupId"));
  if (result.ok) revalidateGroup(access.orgSlug, groupId);
  return result;
}

export async function deleteEventGroupAction(input: unknown): Promise<GroupResult<{ detached: number }>> {
  const parsed = groupSchema.safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug);
  if (!access.ok) return access;
  const result = await deleteEventGroup(access.ctx, parsed.data.groupId);
  if (result.ok) revalidateGroup(access.orgSlug, parsed.data.groupId);
  return result;
}

export async function addEventToGroupAction(input: unknown): Promise<GroupResult> {
  const parsed = groupEventSchema.extend({ role: z.unknown() }).safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug);
  if (!access.ok) return access;
  const result = await addEventToGroup(access.ctx, parsed.data.groupId, parsed.data.eventId, parsed.data.role);
  if (result.ok) revalidateGroup(access.orgSlug, parsed.data.groupId, parsed.data.eventId);
  return result;
}

export async function setEventGroupRoleAction(input: unknown): Promise<GroupResult> {
  const parsed = groupEventSchema.extend({ role: z.unknown() }).safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug);
  if (!access.ok) return access;
  const result = await setEventGroupRole(access.ctx, parsed.data.groupId, parsed.data.eventId, parsed.data.role);
  if (result.ok) revalidateGroup(access.orgSlug, parsed.data.groupId, parsed.data.eventId);
  return result;
}

export async function removeEventFromGroupAction(input: unknown): Promise<GroupResult> {
  const parsed = groupEventSchema.safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug);
  if (!access.ok) return access;
  const result = await removeEventFromGroup(access.ctx, parsed.data.groupId, parsed.data.eventId);
  if (result.ok) revalidateGroup(access.orgSlug, parsed.data.groupId, parsed.data.eventId);
  return result;
}

export async function upsertGroupFieldAction(input: unknown): Promise<GroupResult<{ fieldId: string }>> {
  const parsed = groupSchema.passthrough().safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug);
  if (!access.ok) return access;
  const groupId = parsed.data.groupId;
  const result = await upsertGroupField(access.ctx, groupId, payload(parsed.data, "groupId"));
  if (result.ok) revalidateGroup(access.orgSlug, groupId);
  return result;
}

export async function deleteGroupFieldAction(input: unknown): Promise<GroupResult> {
  const parsed = groupSchema.extend({ fieldId: z.string().trim().min(1).max(64) }).safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug);
  if (!access.ok) return access;
  const result = await deleteGroupField(access.ctx, parsed.data.groupId, parsed.data.fieldId);
  if (result.ok) revalidateGroup(access.orgSlug, parsed.data.groupId);
  return result;
}

export async function reorderGroupFieldsAction(input: unknown): Promise<GroupResult> {
  const parsed = groupSchema.extend({ fieldIds: z.array(z.string()) }).safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug);
  if (!access.ok) return access;
  const result = await reorderGroupFields(access.ctx, parsed.data.groupId, parsed.data.fieldIds);
  if (result.ok) revalidateGroup(access.orgSlug, parsed.data.groupId);
  return result;
}

export async function setEventGroupPublishedAction(input: unknown): Promise<GroupResult<{ isPublished: boolean }>> {
  const parsed = groupSchema.extend({ published: z.boolean() }).safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug, "action", "events.publish");
  if (!access.ok) return access;
  const result = await setEventGroupPublished(access.ctx, parsed.data.groupId, parsed.data.published);
  if (result.ok) {
    revalidateGroup(access.orgSlug, parsed.data.groupId);
    revalidatePath(`/${access.orgSlug}`, "layout");
  }
  return result;
}

/**
 * Remove guardian details and question answers once the group has ended
 * (lib/core/groupPersonalData.ts). It can't be undone, so it needs
 * `guests.removeData` (owners and admins; no custom role holds it) and a
 * recent sign-in.
 */
export async function removeGroupPersonalDataAction(input: unknown): Promise<GroupResult<RemovedPersonalData>> {
  const parsed = groupSchema.safeParse(input);
  if (!parsed.success) return invalid;
  const access = await gate(parsed.data.organisationSlug, "action", "guests.removeData", "For security, sign in again before removing personal details.");
  if (!access.ok) return access;
  const result = await removeGroupPersonalData(access.ctx, parsed.data.groupId);
  if (result.ok) revalidateGroup(access.orgSlug, parsed.data.groupId);
  return result;
}
