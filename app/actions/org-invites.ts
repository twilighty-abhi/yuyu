"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { createOrgInviteSchema, revokeOrgInviteSchema } from "@/lib/validators";
import type { ActionResult } from "./org";
import { flattenZodErrors } from "./utils";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { memberStillHolds } from "@/lib/memberInviteCleanup";
import { createOrganisationInviteToken, hashOrganisationInviteToken, organisationInviteTokenPlaceholder } from "@/lib/organisationInviteToken";

export async function createOrgInvite(input: unknown): Promise<
  ActionResult<{ token: string; inviteId: string }>
> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }
  if (await isActionRateLimited("invite", session.user.id)) {
    return { ok: false, error: "Too many invite requests. Please try again later." };
  }

  const parsed = createOrgInviteSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug } = parsed.data;
  const customRoleId = parsed.data.customRoleId ?? null;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = await getMembership(session.user.id, org.id);
  if (!hasOrgPermission(membership, "members.invite")) {
    return { ok: false, error: "You do not have permission to invite members." };
  }
  // Choosing a custom role for the newcomer is assigning it: owner only (members.roles).
  if (customRoleId) {
    if (!hasOrgPermission(membership, "members.roles")) {
      return { ok: false, error: "Only the organisation owner can invite someone with a custom role." };
    }
    const role = await prisma.organisationRole.findFirst({ where: { id: customRoleId, organisationId: org.id, archivedAt: null }, select: { id: true } });
    if (!role) return { ok: false, error: "That role is no longer available." };
  }

  // Single-use link. Default expiry: 7 days.
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  // Retry on token collision (very unlikely, but unique constraint exists).
  for (let attempt = 0; attempt < 3; attempt++) {
    // Only the digest is stored: this response is the one time the link exists in full.
    const token = createOrganisationInviteToken();
    try {
      const userId = session.user.id;
      const invite = await prisma.$transaction(async (tx) => {
        // Invite links a member created are deleted when they lose `members.invite`
        // (lib/core/memberAccessCleanup.ts); read it again under their row lock so a link
        // created while they are being removed or demoted cannot outlive that.
        if (!(await memberStillHolds(tx, userId, org.id, "members.invite"))) return null;
        const created = await tx.organisationInvite.create({
          data: {
            organisationId: org.id,
            tokenHash: hashOrganisationInviteToken(token),
            token: organisationInviteTokenPlaceholder(),
            role: "MEMBER",
            customRoleId,
            createdByUserId: userId,
            expiresAt,
          },
          select: { id: true },
        });
        await recordAuditEvent({ action: "ORGANISATION_INVITE_CREATED", actorUserId: userId, organisationId: org.id, targetType: "OrganisationInvite", targetId: created.id, ...(customRoleId ? { metadata: { customRoleId } } : {}), client: tx });
        return created;
      });
      if (!invite) return { ok: false, error: "You do not have permission to invite members." };
      revalidatePath(`/dashboard/${org.slug}/members`);
      return { ok: true, data: { token, inviteId: invite.id } };
    } catch (e: unknown) {
      if (
        typeof e === "object" &&
        e !== null &&
        "code" in e &&
        (e as { code: string }).code === "P2002"
      ) {
        continue;
      }
      console.error("[organisation invite] creation failed");
      return { ok: false, error: "Could not create invite link." };
    }
  }

  return { ok: false, error: "Could not create invite link. Please try again." };
}

export async function revokeOrgInvite(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }
  if (await isActionRateLimited("invite", session.user.id)) {
    return { ok: false, error: "Too many invite requests. Please try again later." };
  }

  const parsed = revokeOrgInviteSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, inviteId } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = await getMembership(session.user.id, org.id);
  if (!hasOrgPermission(membership, "members.invite")) {
    return { ok: false, error: "You do not have permission." };
  }

  const invite = await prisma.organisationInvite.findFirst({
    where: { id: inviteId, organisationId: org.id },
    select: { id: true, usedAt: true },
  });
  if (!invite) return { ok: false, error: "Invite not found." };
  if (invite.usedAt) return { ok: false, error: "Invite is already used." };

  await prisma.organisationInvite.delete({ where: { id: invite.id } });
  await recordAuditEvent({ action: "ORGANISATION_INVITE_REVOKED", actorUserId: session.user.id, organisationId: org.id, targetType: "OrganisationInvite", targetId: invite.id });
  revalidatePath(`/dashboard/${org.slug}/members`);
  return { ok: true };
}
