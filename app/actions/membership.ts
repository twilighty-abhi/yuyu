"use server";

import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import {
  canDeleteOrg,
  canManageMembers,
  getMembership,
  hasOrgPermission,
} from "@/lib/permissions";
import { setMemberRole } from "@/lib/core/organisationRoles";
import {
  deleteOrganisationSchema,
  removeMemberSchema,
  updateMemberRoleSchema,
} from "@/lib/validators";
import type { ActionResult } from "./org";
import { flattenZodErrors } from "./utils";
import { recordAuditEvent } from "@/lib/audit";
import { hasRecentAuthentication } from "@/lib/reauth";
import { purgeOrganisationUploads } from "@/lib/uploadCleanup";
import { lockUserRow } from "@/lib/memberInviteCleanup";
import { accessLossAuditMetadata, endMembershipAccess, MEMBERSHIP_CHANGE_TRANSACTION } from "@/lib/core/memberAccessCleanup";
import { memberRemovalRefusal } from "@/lib/memberRemoval";
import { CUSTOM_ROLE_GRANT_SELECT } from "@/lib/permissionCatalogue";

/**
 * Change a member's role: Admin, or Member with an optional custom role
 * (docs/PERMISSIONS.md#custom-roles). Owner only, after a recent sign-in;
 * lib/core/organisationRoles.ts `setMemberRole` re-checks and does the work.
 */

export async function updateMemberRole(
  input: unknown,
): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }

  const parsed = updateMemberRoleSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, targetUserId, role, customRoleId } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const actor = await getMembership(session.user.id, org.id);
  if (!canManageMembers(actor)) {
    return { ok: false, error: "Only the organisation owner can change roles." };
  }
  if (!(await hasRecentAuthentication())) {
    return { ok: false, error: "For security, sign in again before changing member roles." };
  }

  // What the person set up with a permission they lose stops with it (lib/core/memberAccessCleanup.ts).
  const result = await setMemberRole(
    { organisationId: org.id, actorUserId: session.user.id },
    { targetUserId, role, customRoleId: role === "MEMBER" ? (customRoleId ?? null) : null },
  );
  if (!result.ok) return { ok: false, error: result.error };

  revalidatePath(`/dashboard/${org.slug}/members`);
  revalidatePath(`/dashboard/${org.slug}`);
  return { ok: true };
}

export async function removeMember(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }

  const parsed = removeMemberSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, targetUserId } = parsed.data;
  if (targetUserId === session.user.id) {
    return { ok: false, error: "You cannot remove yourself this way." };
  }

  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const actor = await getMembership(session.user.id, org.id);
  if (!actor || !hasOrgPermission(actor, "members.remove")) {
    return { ok: false, error: "You do not have permission to remove members." };
  }
  // Removal ends the person's access and what they set up (below): a recent sign-in, like role changes.
  if (!(await hasRecentAuthentication())) {
    return { ok: false, error: "For security, sign in again before removing members.", reauthRequired: true };
  }

  const target = await getMembership(targetUserId, org.id);
  if (!target) return { ok: false, error: "Member not found." };
  const refusal = memberRemovalRefusal(actor, target);
  if (refusal) return { ok: false, error: refusal };

  const actorUserId = session.user.id;
  const outcome = await prisma.$transaction(async (tx) => {
    // Both people's User rows (in id order, so two removals can't deadlock),
    // the lock role changes and leaving take, then their custom roles FOR
    // SHARE, so neither side's role or permissions change between the check
    // below and the delete.
    for (const userId of [actorUserId, target.userId].sort()) await lockUserRow(tx, userId);
    const memberKey = (userId: string) => ({ userId_organisationId: { userId, organisationId: org.id } });
    const assigned = await tx.membership.findMany({ where: { organisationId: org.id, userId: { in: [actorUserId, target.userId] }, customRoleId: { not: null } }, select: { customRoleId: true } });
    const roleIds = [...new Set(assigned.map((row) => row.customRoleId!))].sort();
    if (roleIds.length) await tx.$queryRaw`SELECT "id" FROM "OrganisationRole" WHERE "id" IN (${Prisma.join(roleIds)}) ORDER BY "id" FOR SHARE`;
    const [lockedActor, lockedTarget] = await Promise.all([
      tx.membership.findUnique({ where: memberKey(actorUserId), include: { customRole: CUSTOM_ROLE_GRANT_SELECT } }),
      tx.membership.findUnique({ where: memberKey(target.userId), include: { customRole: CUSTOM_ROLE_GRANT_SELECT } }),
    ]);
    if (!lockedTarget) return { ok: false as const, error: "Member not found." };
    if (!lockedActor || !hasOrgPermission(lockedActor, "members.remove")) return { ok: false as const, error: "You do not have permission to remove members." };
    const lockedRefusal = memberRemovalRefusal(lockedActor, lockedTarget);
    if (lockedRefusal) return { ok: false as const, error: lockedRefusal };
    await tx.membership.delete({ where: { id: lockedTarget.id } });
    // Removing someone ends all their access here: invites they created, their co-organiser
    // grants and AI assistants, and the integrations and webhooks they set up
    // (docs/PERMISSIONS.md, "When a member loses access").
    const user = await tx.user.findUnique({ where: { id: target.userId }, select: { email: true } });
    const ended = await endMembershipAccess(tx, { organisationId: org.id, user: { id: target.userId, email: user?.email ?? null }, reason: "removed", actorUserId });
    await recordAuditEvent({
      action: "MEMBER_REMOVED",
      actorUserId: actorUserId,
      organisationId: org.id,
      targetType: "membership",
      targetId: target.id,
      metadata: {
        ...accessLossAuditMetadata(ended),
        coOrganiserGrantsRemoved: ended.coOrganiserGrantsRemoved,
        assistantConnectionsRevoked: ended.assistantConnectionsRevoked,
      },
      client: tx,
    });
    return { ok: true as const };
  }, MEMBERSHIP_CHANGE_TRANSACTION);
  if (!outcome.ok) return outcome;

  revalidatePath(`/dashboard/${org.slug}/members`);
  revalidatePath(`/dashboard/${org.slug}`);
  return { ok: true };
}

export async function deleteOrganisation(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }

  const parsed = deleteOrganisationSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const org = await prisma.organisation.findUnique({
    where: { slug: parsed.data.organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = await getMembership(session.user.id, org.id);
  if (!canDeleteOrg(membership)) {
    return { ok: false, error: "Only the organisation owner can delete it." };
  }
  if (!(await hasRecentAuthentication())) {
    return { ok: false, error: "For security, sign in again before deleting an organisation." };
  }

  const slug = org.slug;
  // One batch transaction (no interactive timeout: the delete cascades every
  // event and registration), so a failed delete leaves no "deleted" record.
  // The audit event deliberately omits organisationId: deleting the
  // organisation cascades its scoped records, while this one must survive at
  // instance level.
  await prisma.$transaction([
    prisma.auditEvent.create({
      data: { action: "ORGANISATION_DELETED", actorUserId: session.user.id, targetType: "organisation", targetId: org.id },
    }),
    prisma.organisation.delete({ where: { id: org.id } }),
  ]);
  // Its Asset rows went with it; remove the stored files too (lib/uploadCleanup.ts).
  await purgeOrganisationUploads(org.id);

  revalidatePath("/dashboard");
  revalidatePath(`/${slug}`);
  return { ok: true };
}
