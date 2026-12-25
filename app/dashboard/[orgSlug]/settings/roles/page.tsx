import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { prisma } from "@/lib/db";
import { hasOrgPermission, requireOrgPermission } from "@/lib/permissions";
import { grantableOrgPermissions, type OrgPermission } from "@/lib/permissionCatalogue";
import { orderedGrants } from "@/lib/organisationRoleRules";
import { PageHeader } from "@/components/ui/display";
import { HelpLink } from "@/components/help/HelpLink";
import { RolesManager, type RoleRow } from "@/components/org-roles/RolesManager";
import { PresetsManager } from "@/components/org-roles/PresetsManager";

export const metadata: Metadata = { title: "Roles", description: "Custom roles and co-organiser presets." };

/** Names listed under each role on this page; the count is always exact. */
const HOLDER_NAMES_SHOWN = 50;
const PAGE_PERMISSIONS: readonly OrgPermission[] = ["members.roles", "events.collaborators"];

/**
 * Settings → Roles (docs/PERMISSIONS.md#custom-roles). Custom roles are for
 * the owner (`members.roles`); co-organiser presets for anyone who manages
 * co-organisers (`events.collaborators`). Every action re-checks.
 */
export default async function RolesPage({ params }: { params: Promise<{ orgSlug: string }> }) {
  const { orgSlug } = await params;
  const { organisation, membership } = await requireOrgPermission(orgSlug, PAGE_PERMISSIONS);
  const canManageRoles = hasOrgPermission(membership, "members.roles");
  const canManagePresets = hasOrgPermission(membership, "events.collaborators");

  const [roles, presets] = await Promise.all([
    canManageRoles
      ? prisma.organisationRole.findMany({
          where: { organisationId: organisation.id },
          orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { name: "asc" }],
          select: {
            id: true,
            name: true,
            description: true,
            permissions: true,
            archivedAt: true,
            updatedAt: true,
            _count: { select: { memberships: true } },
            memberships: { orderBy: { createdAt: "asc" }, take: HOLDER_NAMES_SHOWN, select: { user: { select: { name: true } } } },
          },
        })
      : [],
    canManagePresets
      ? prisma.collaboratorPreset.findMany({ where: { organisationId: organisation.id }, orderBy: { name: "asc" }, select: { id: true, name: true, permissions: true } })
      : [],
  ]);

  const rows: RoleRow[] = roles.map((role) => ({
    id: role.id,
    name: role.name,
    description: role.description,
    permissions: grantableOrgPermissions(role.permissions),
    archived: role.archivedAt != null,
    updatedAt: role.updatedAt.toISOString(),
    memberCount: role._count.memberships,
    memberNames: role.memberships.map((holder) => holder.user.name?.trim() || "Unnamed member"),
  }));

  return (
    <div className="flex flex-col gap-8 pb-6">
      <div className="flex flex-col gap-3">
        <Link href={`/dashboard/${organisation.slug}/settings`} className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-semibold text-ink-secondary hover:text-ink">
          <ArrowLeft aria-hidden className="size-4" />
          Settings
        </Link>
        <PageHeader
          title="Roles"
          description={
            canManageRoles
              ? "Give members exactly the permissions they need. Owners and admins keep their fixed roles, and a custom role can never do more than an admin."
              : "Save sets of co-organiser permissions to pick from when you invite someone to an event."
          }
          actions={<HelpLink article="organisations/custom-roles">Custom roles guide</HelpLink>}
        />
      </div>
      {canManageRoles ? <RolesManager organisationSlug={organisation.slug} roles={rows} /> : null}
      {canManagePresets ? (
        <PresetsManager
          organisationSlug={organisation.slug}
          presets={presets.map((preset) => ({ id: preset.id, name: preset.name, permissions: orderedGrants(preset.permissions) }))}
        />
      ) : null}
    </div>
  );
}
