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
