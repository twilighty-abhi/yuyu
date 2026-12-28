import "server-only";

import { prisma } from "@/lib/db";
import { hashEventCollaboratorToken } from "@/lib/eventCollaboratorToken";
import { lockUserRow, retireCollaboratorInvites, type CollaboratorTarget } from "@/lib/memberInviteCleanup";
import { resolveOrganisationInviteId } from "@/lib/organisationInviteToken";

export type InviteAcceptance =
  | { ok: true; href: string }
  | { ok: false; reason: "unavailable" | "wrong-account" };

export async function acceptOrganisationInviteToken(token: string, userId: string): Promise<InviteAcceptance> {
  return prisma.$transaction(async (tx) => {
    const inviteId = await resolveOrganisationInviteId(tx, token);
    const invite = inviteId ? await tx.organisationInvite.findUnique({
      where: { id: inviteId },
      select: { id: true, role: true, organisationId: true, usedAt: true, expiresAt: true, organisation: { select: { slug: true } }, customRole: { select: { id: true, organisationId: true, archivedAt: true } } },
    }) : null;
    const now = new Date();
    if (!invite || invite.usedAt || (invite.expiresAt && invite.expiresAt <= now)) return { ok: false, reason: "unavailable" };
    const claim = await tx.organisationInvite.updateMany({
      where: { id: invite.id, usedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      data: { usedAt: now, usedByUserId: userId },
    });
    if (claim.count !== 1) return { ok: false, reason: "unavailable" };
    // A custom role on the invite applies only while it is active and belongs to this organisation;
    // otherwise the newcomer is a plain member. An existing membership is left as it is.
    const customRole = invite.customRole;
    let customRoleId = invite.role === "MEMBER" && customRole && !customRole.archivedAt && customRole.organisationId === invite.organisationId ? customRole.id : null;
    if (customRoleId) {
      // Serialises with archiving (which locks the role FOR UPDATE): a role archived meanwhile is not applied.
      const active = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OrganisationRole" WHERE "id" = ${customRoleId} AND "archivedAt" IS NULL FOR SHARE`;
      if (active.length === 0) customRoleId = null;
    }
    await tx.membership.upsert({
      where: { userId_organisationId: { userId, organisationId: invite.organisationId } },
      create: { userId, organisationId: invite.organisationId, role: invite.role, customRoleId },
      update: {},
    });
    await tx.auditEvent.create({ data: { action: "ORGANISATION_INVITE_ACCEPTED", actorUserId: userId, organisationId: invite.organisationId, targetType: "OrganisationInvite", targetId: invite.id } });
    return { ok: true, href: `/dashboard/${invite.organisation.slug}` };
  });
}

export async function acceptEventCollaboratorInviteToken(token: string, user: { id: string; email: string }): Promise<InviteAcceptance> {
  const tokenHash = hashEventCollaboratorToken(token);
  return prisma.$transaction(async (tx) => {
    // Serialises with removal and leaving (lockUserRow), so a grant cannot outlive them.
    await lockUserRow(tx, user.id);
    const invite = await tx.eventCollaboratorInvite.findUnique({
      where: { tokenHash },
      select: {
        id: true, email: true, eventId: true, eventSeriesId: true, permissions: true, usedAt: true, expiresAt: true, createdAt: true, createdByUserId: true,
        event: { select: { organisation: { select: { id: true, slug: true } } } },
        series: { select: { organisation: { select: { id: true, slug: true } } } },
      },
    });
    const now = new Date();
    if (!invite || invite.usedAt || invite.expiresAt <= now) return { ok: false, reason: "unavailable" };
    if (invite.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) return { ok: false, reason: "wrong-account" };
    const target: CollaboratorTarget | null = invite.eventId ? { eventId: invite.eventId } : invite.eventSeriesId ? { eventSeriesId: invite.eventSeriesId } : null;
    if (!target) throw new Error("Collaborator invite has no target.");
    // An invite older than the latest change to this person's grants (an admin
    // narrowed them, or a newer invite was accepted) must not overwrite it.
    const existing = await tx.eventCollaborator.findFirst({ where: { ...target, userId: user.id }, select: { updatedAt: true } });
    if (existing && invite.createdAt < existing.updatedAt) return { ok: false, reason: "unavailable" };
    const claim = await tx.eventCollaboratorInvite.updateMany({
      where: { id: invite.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now, usedByUserId: user.id },
    });
    if (claim.count !== 1) return { ok: false, reason: "unavailable" };
    const acceptedAt = new Date();
    // The member who sent the invite gave this grant (docs/PERMISSIONS.md, "When a member loses access").
    const grantedByUserId = invite.createdByUserId;
    if ("eventId" in target) {
      await tx.eventCollaborator.upsert({
        where: { eventId_userId: { eventId: target.eventId, userId: user.id } },
        create: { eventId: target.eventId, userId: user.id, permissions: invite.permissions, grantedByUserId, updatedAt: acceptedAt },
        update: { permissions: invite.permissions, grantedByUserId, updatedAt: acceptedAt },
      });
    } else {
      await tx.eventCollaborator.upsert({
        where: { eventSeriesId_userId: { eventSeriesId: target.eventSeriesId, userId: user.id } },
        create: { eventSeriesId: target.eventSeriesId, userId: user.id, permissions: invite.permissions, grantedByUserId, updatedAt: acceptedAt },
        update: { permissions: invite.permissions, grantedByUserId, updatedAt: acceptedAt },
      });
    }
    // Other unused invites for the same person and event are superseded by this one.
    await retireCollaboratorInvites(tx, target, invite.email, invite.id);
    const organisation = invite.event?.organisation ?? invite.series?.organisation;
    if (!organisation) throw new Error("Collaborator invite target has no organisation.");
    await tx.auditEvent.create({ data: { action: "EVENT_COLLABORATOR_INVITE_ACCEPTED", actorUserId: user.id, organisationId: organisation.id, targetType: "EventCollaboratorInvite", targetId: invite.id } });
    const href = invite.eventId ? `/dashboard/${organisation.slug}/event/${invite.eventId}` : `/dashboard/${organisation.slug}/series/${invite.eventSeriesId}`;
    return { ok: true, href };
  });
}
