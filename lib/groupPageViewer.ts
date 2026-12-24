import "server-only";

import { prisma } from "@/lib/db";
import { canManageEvents, getMembership } from "@/lib/permissions";
import { loadPublicGroup, type PublicGroup } from "@/lib/core/groupPasses";

export type GroupPageView = {
  group: PublicGroup;
  /** An owner or admin looking at an unpublished group. */
  preview: boolean;
  /**
   * Count this view (docs/EVENT_GROUPS.md, "Page visits"): only a published
   * group seen by someone who can't manage it, never an owner's or admin's
   * own look at the page, published or not.
   */
  countVisit: boolean;
};

/** The viewer is an owner or admin of the organisation, who may manage its groups. */
async function canManageGroups(userId: string | null, orgSlug: string): Promise<boolean> {
  if (!userId) return false;
  const organisation = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true } });
  return Boolean(organisation && canManageEvents(await getMembership(userId, organisation.id)));
}

/**
 * What the public event-group page shows this viewer (docs/EVENT_GROUPS.md).
 * An unpublished group is visible only to the organisation's owners and
 * admins, as a preview; anyone else gets null, the same as an unknown address.
 */
export async function loadGroupPageForViewer(orgSlug: string, groupSlug: string, userId: string | null): Promise<GroupPageView | null> {
  const group = await loadPublicGroup(orgSlug, groupSlug);
  if (group) return { group, preview: false, countVisit: group.isPublished && !(await canManageGroups(userId, orgSlug)) };
  if (!(await canManageGroups(userId, orgSlug))) return null;
  const preview = await loadPublicGroup(orgSlug, groupSlug, { preview: true });
  return preview ? { group: preview, preview: true, countVisit: false } : null;
}
