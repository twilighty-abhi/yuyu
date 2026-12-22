import "server-only";

import type { Prisma } from "@prisma/client";

/**
 * Unused invites a person created for one organisation stop working when that
 * person stops being an owner or admin of it (removed, demoted to member, or
 * left). Otherwise a link they kept would let them re-join as a member, and a
 * co-organiser invite they addressed to another account of theirs would still
 * grant its event permissions, without any current admin acting.
 *
 * Runs inside the caller's transaction, next to the membership change.
 * Accepted invites and existing co-organiser grants are left alone.
 */
export async function revokeInvitesCreatedBy(
  tx: Prisma.TransactionClient,
  organisationId: string,
  userId: string,
): Promise<{ organisationInvites: number; collaboratorInvites: number }> {
  const [organisationInvites, collaboratorInvites] = await Promise.all([
    tx.organisationInvite.deleteMany({ where: { organisationId, createdByUserId: userId, usedAt: null } }),
    tx.eventCollaboratorInvite.deleteMany({
      where: {
        createdByUserId: userId,
        usedAt: null,
        OR: [{ event: { organisationId } }, { series: { organisationId } }],
      },
    }),
  ]);
  return { organisationInvites: organisationInvites.count, collaboratorInvites: collaboratorInvites.count };
}

/**
 * Row lock on the person whose access changes. Removal, leaving and
 * co-organiser invite acceptance all take it first, so an acceptance that
 * races a removal either commits before it (and its grant is then removed)
 * or reads the invites after it (and finds them gone).
 */
export async function lockUserRow(tx: Prisma.TransactionClient, userId: string) {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
}

/** The co-organiser grants a person holds on one organisation's events and series. */
export function coOrganiserGrantsWhere(organisationId: string, userId: string): Prisma.EventCollaboratorWhereInput {
  return { userId, OR: [{ event: { organisationId } }, { series: { organisationId } }] };
}

/**
 * Removing someone from an organisation, or them leaving it, ends all their
 * access to it (owner decision D4 of the 2026-12 audit): their co-organiser
 * grants on the organisation's events and series are deleted, and so are the
 * unused co-organiser invites addressed to their email there, so a pending
 * invite cannot hand the access straight back.
 *
 * Runs inside the caller's transaction, next to the membership delete.
 */
export async function removeCoOrganiserAccess(
  tx: Prisma.TransactionClient,
  organisationId: string,
  user: { id: string; email: string | null },
): Promise<{ grantsRemoved: number; invitesRevoked: number }> {
  const [grants, invites] = await Promise.all([
    tx.eventCollaborator.deleteMany({ where: coOrganiserGrantsWhere(organisationId, user.id) }),
    user.email
      ? tx.eventCollaboratorInvite.deleteMany({
          where: {
            email: { equals: user.email.trim(), mode: "insensitive" },
            usedAt: null,
            OR: [{ event: { organisationId } }, { series: { organisationId } }],
          },
        })
      : Promise.resolve({ count: 0 }),
  ]);
  return { grantsRemoved: grants.count, invitesRevoked: invites.count };
}

export type CollaboratorTarget = { eventId: string } | { eventSeriesId: string };

/**
 * Unused co-organiser invites for one email and one event or series. Revoking
 * or changing a co-organiser's grants, a newer invite, and an accepted invite
 * each retire these, so an older invite still in someone's inbox can neither
 * restore revoked access nor widen narrowed grants.
 */
export async function retireCollaboratorInvites(
  tx: Prisma.TransactionClient,
  target: CollaboratorTarget,
  email: string | null | undefined,
  exceptInviteId?: string,
): Promise<number> {
  if (!email) return 0;
  const deleted = await tx.eventCollaboratorInvite.deleteMany({
    where: {
      ...("eventId" in target ? { eventId: target.eventId } : { eventSeriesId: target.eventSeriesId }),
      email: { equals: email.trim(), mode: "insensitive" },
      usedAt: null,
      ...(exceptInviteId ? { id: { not: exceptInviteId } } : {}),
    },
  });
  return deleted.count;
}
