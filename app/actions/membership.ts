"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import {
  canDeleteOrg,
  canManageMembers,
  getMembership,
  isOrgAdmin,
} from "@/lib/permissions";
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
import { lockUserRow, removeCoOrganiserAccess, revokeInvitesCreatedBy } from "@/lib/memberInviteCleanup";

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

  const { organisationSlug, targetUserId, role } = parsed.data;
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

  const target = await getMembership(targetUserId, org.id);
  if (!target) return { ok: false, error: "Member not found." };
  if (target.role === "OWNER") {
    return { ok: false, error: "The owner role cannot be changed here." };
  }

  await prisma.$transaction(async (tx) => {
    await tx.membership.update({
      where: { id: target.id },
      data: { role },
    });
    // A demoted admin can no longer invite, so the invites they created stop working too.
    const revoked = role === "MEMBER" ? await revokeInvitesCreatedBy(tx, org.id, target.userId) : null;
    await recordAuditEvent({
      action: "MEMBERSHIP_ROLE_CHANGED",
      actorUserId: session.user.id,
      organisationId: org.id,
      targetType: "membership",
      targetId: target.id,
      metadata: { role, ...(revoked ? { invitesRevoked: revoked.organisationInvites + revoked.collaboratorInvites } : {}) },
      client: tx,
    });
  });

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
  if (!actor || !isOrgAdmin(actor.role)) {
    return { ok: false, error: "You do not have permission to remove members." };
  }

  const target = await getMembership(targetUserId, org.id);
  if (!target) return { ok: false, error: "Member not found." };
  if (target.role === "OWNER") {
    return { ok: false, error: "Cannot remove the organisation owner." };
  }
  if (actor.role === "ADMIN" && target.role !== "MEMBER") {
    return { ok: false, error: "Admins can only remove members." };
  }

  await prisma.$transaction(async (tx) => {
    await lockUserRow(tx, target.userId);
    await tx.membership.delete({ where: { id: target.id } });
    // Invite links and co-organiser invites the removed person created stop working with them.
    const revoked = await revokeInvitesCreatedBy(tx, org.id, target.userId);
    // Removing someone ends all their access here, co-organiser grants included (docs/PERMISSIONS.md).
    const user = await tx.user.findUnique({ where: { id: target.userId }, select: { email: true } });
    const access = await removeCoOrganiserAccess(tx, org.id, { id: target.userId, email: user?.email ?? null });
    await recordAuditEvent({
      action: "MEMBER_REMOVED",
      actorUserId: session.user.id,
      organisationId: org.id,
      targetType: "membership",
      targetId: target.id,
      metadata: {
        invitesRevoked: revoked.organisationInvites + revoked.collaboratorInvites + access.invitesRevoked,
        coOrganiserGrantsRemoved: access.grantsRemoved,
      },
      client: tx,
    });
  });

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
