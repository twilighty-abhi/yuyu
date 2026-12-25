"use server";

import { revalidatePath } from "next/cache";
import type { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { hasRecentAuthentication } from "@/lib/reauth";
import {
  archiveOrganisationRole,
  createCollaboratorPreset,
  createOrganisationRole,
  deleteCollaboratorPreset,
  restoreOrganisationRole,
  updateCollaboratorPreset,
  updateOrganisationRole,
  type RolesContext,
  type RolesResult,
} from "@/lib/core/organisationRoles";
import {
  createPresetSchema,
  createRoleSchema,
  presetIdSchema,
  roleIdSchema,
  updatePresetSchema,
  updateRoleSchema,
} from "@/lib/organisationRoleRules";
import { flattenZodErrors } from "./utils";
import type { ActionResult } from "./org";

/*
 * Settings → Roles (docs/PERMISSIONS.md#custom-roles). Thin wrappers: sign-in,
 * rate limit, a recent sign-in for anything that changes someone's access,
 * and input parsing. lib/core/organisationRoles.ts checks the permission
 * (`members.roles` for roles, `events.collaborators` for presets) and does
 * the work.
 */

type Parsed<T> = { ok: true; data: T } | { ok: false; error: string; fieldErrors?: Record<string, string[]> };

async function begin<T extends { organisationSlug: string }>(
  schema: z.ZodType<T>,
  input: unknown,
  options: { reauth: boolean },
): Promise<Parsed<{ ctx: RolesContext; slug: string; input: T }>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Please try again shortly." };
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the highlighted fields.", fieldErrors: flattenZodErrors(parsed.error) };
  const organisation = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug }, select: { id: true, slug: true } });
  if (!organisation) return { ok: false, error: "Organisation not found." };
  if (options.reauth && !(await hasRecentAuthentication())) {
    return { ok: false, error: "For security, sign in again before changing roles." };
  }
  return { ok: true, data: { ctx: { organisationId: organisation.id, actorUserId: session.user.id }, slug: organisation.slug, input: parsed.data } };
}

function finish<T>(result: RolesResult<T>, slug: string): ActionResult<T> {
  if (!result.ok) return { ok: false, error: result.error };
  revalidatePath(`/dashboard/${slug}/settings/roles`);
  revalidatePath(`/dashboard/${slug}/members`);
  return { ok: true, data: result.data };
}

export async function createRoleAction(input: unknown): Promise<ActionResult<{ roleId: string }>> {
  const started = await begin(createRoleSchema, input, { reauth: true });
  if (!started.ok) return started;
  const { ctx, slug, input: data } = started.data;
  return finish(await createOrganisationRole(ctx, data), slug);
}

export async function updateRoleAction(input: unknown): Promise<ActionResult<{ members: number }>> {
  const started = await begin(updateRoleSchema, input, { reauth: true });
  if (!started.ok) return started;
  const { ctx, slug, input: data } = started.data;
  const result = await updateOrganisationRole(ctx, { ...data, expectedUpdatedAt: new Date(data.expectedUpdatedAt) });
  return finish(result.ok ? { ok: true, data: { members: result.data.members } } : result, slug);
}

export async function archiveRoleAction(input: unknown): Promise<ActionResult<{ members: number }>> {
  const started = await begin(roleIdSchema, input, { reauth: true });
  if (!started.ok) return started;
  const { ctx, slug, input: data } = started.data;
  return finish(await archiveOrganisationRole(ctx, data), slug);
}

export async function restoreRoleAction(input: unknown): Promise<ActionResult> {
  const started = await begin(roleIdSchema, input, { reauth: true });
  if (!started.ok) return started;
  const { ctx, slug, input: data } = started.data;
  return finish(await restoreOrganisationRole(ctx, data), slug);
}

export async function createPresetAction(input: unknown): Promise<ActionResult<{ presetId: string }>> {
  const started = await begin(createPresetSchema, input, { reauth: false });
  if (!started.ok) return started;
  const { ctx, slug, input: data } = started.data;
  return finish(await createCollaboratorPreset(ctx, data), slug);
}

export async function updatePresetAction(input: unknown): Promise<ActionResult> {
  const started = await begin(updatePresetSchema, input, { reauth: false });
  if (!started.ok) return started;
  const { ctx, slug, input: data } = started.data;
  return finish(await updateCollaboratorPreset(ctx, data), slug);
}

export async function deletePresetAction(input: unknown): Promise<ActionResult> {
  const started = await begin(presetIdSchema, input, { reauth: false });
  if (!started.ok) return started;
  const { ctx, slug, input: data } = started.data;
  return finish(await deleteCollaboratorPreset(ctx, data), slug);
}
