import type { MembershipRole } from "@prisma/client";
import { hasOrgPermission, type OrgPermissionSubject } from "@/lib/permissionCatalogue";

/*
 * Who may remove whom (docs/PERMISSIONS.md, "Target rules"). Pure, so the
 * Members page buttons and `removeMember` give the same answer.
 *
 * - Nobody removes the owner, and nobody removes themselves here.
 * - The owner removes anyone else.
 * - An admin removes people with the Member role (custom roles included).
 * - A member whose custom role holds `members.remove` removes only plain
 *   members (no active custom role), so a custom role never removes a peer
 *   who may hold as much access as they do.
 */

type Target = { role: MembershipRole; customRoleActive: boolean };

export function canRemoveMemberTarget(actor: OrgPermissionSubject | null | undefined, target: Target): boolean {
  if (!actor || !hasOrgPermission(actor, "members.remove")) return false;
  if (target.role === "OWNER") return false;
  if (actor.role === "OWNER") return true;
  if (actor.role === "ADMIN") return target.role === "MEMBER";
  return target.role === "MEMBER" && !target.customRoleActive;
}

/** Whether a membership's custom role currently counts (assigned, active, same organisation). */
export function customRoleIsActive(membership: OrgPermissionSubject): boolean {
  const role = membership.customRole;
  return membership.role === "MEMBER" && Boolean(role && !role.archivedAt && role.organisationId === membership.organisationId);
}

/** The refusal `removeMember` shows, or null when the removal is allowed. */
export function memberRemovalRefusal(actor: OrgPermissionSubject, target: OrgPermissionSubject): string | null {
  if (target.role === "OWNER") return "Cannot remove the organisation owner.";
  if (canRemoveMemberTarget(actor, { role: target.role, customRoleActive: customRoleIsActive(target) })) return null;
  if (actor.role === "ADMIN") return "Admins can only remove members.";
  return "You can only remove members who don't have a custom role.";
}
