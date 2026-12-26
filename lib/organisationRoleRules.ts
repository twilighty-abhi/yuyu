import { EventPermission } from "@prisma/client";
import { z } from "@/lib/zod";
import {
  ORG_PERMISSION_CATALOGUE,
  avoidsReservedEventGrants,
  grantableOrgPermissions,
  isGrantableOrgPermission,
  isOrgPermission,
  type OrgPermission,
} from "@/lib/permissionCatalogue";

/*
 * Input rules for custom roles and co-organiser presets
 * (docs/PERMISSIONS.md#custom-roles). Shared by the Server Actions, the
 * cores in lib/core/organisationRoles.ts and the Settings → Roles forms, so
 * the browser and the server refuse the same things. Never authorisation on
 * its own: the cores re-check the caller's permission.
 */

/** Active custom roles one organisation may have at a time. */
export const MAX_CUSTOM_ROLES = 25;
/** Co-organiser presets one organisation may save. */
export const MAX_COLLABORATOR_PRESETS = 30;
export const ROLE_NAME_MAX = 60;
export const ROLE_DESCRIPTION_MAX = 300;

/** Display names that would read as a built-in role. */
const RESERVED_ROLE_NAMES = new Set(["owner", "admin", "administrator", "member", "co-organiser", "co-organizer", "collaborator"]);

export function isReservedRoleName(name: string): boolean {
  return RESERVED_ROLE_NAMES.has(name.trim().toLowerCase());
}

const name = z
  .string()
  .trim()
  .min(1, "Give the role a name.")
  .max(ROLE_NAME_MAX, `Keep the name to ${ROLE_NAME_MAX} characters.`)
  .refine((value) => !isReservedRoleName(value), "That name belongs to a built-in role. Choose another.");

const description = z.string().trim().max(ROLE_DESCRIPTION_MAX, `Keep the description to ${ROLE_DESCRIPTION_MAX} characters.`).default("");

/**
 * A custom role's permissions: catalogue ids that a custom role may hold.
 * Owner-only ids and anything that could escalate (`grantable: false`) are
 * refused by name rather than silently dropped, so the form shows why.
 */
export const customRolePermissionsSchema = z
  .array(z.string().trim().max(64))
  .max(64)
  .superRefine((values, ctx) => {
    for (const value of values) {
      if (!isOrgPermission(value)) {
        ctx.addIssue({ code: "custom", message: "Unknown permission." });
        return;
      }
      if (!isGrantableOrgPermission(value)) {
        ctx.addIssue({ code: "custom", message: `${ORG_PERMISSION_CATALOGUE[value].label} can't be given to a custom role.` });
        return;
      }
    }
  })
  .transform((values) => grantableOrgPermissions(values));

const organisationSlug = z.string().trim().min(1).max(120);
const id = z.string().trim().min(1).max(128);

export const createRoleSchema = z.object({ organisationSlug, name, description, permissions: customRolePermissionsSchema }).strict();

export const updateRoleSchema = z
  .object({
    organisationSlug,
    roleId: id,
    name,
    description,
    permissions: customRolePermissionsSchema,
    /** The role's `updatedAt` (ISO) when the editor opened; a newer save wins and this one is refused. */
    expectedUpdatedAt: z.iso.datetime(),
  })
  .strict();

export const roleIdSchema = z.object({ organisationSlug, roleId: id }).strict();

const presetPermissions = z
  .array(z.nativeEnum(EventPermission))
  .min(1, "Choose at least one permission.")
  .max(Object.keys(EventPermission).length)
  .refine((values) => new Set(values).size === values.length, "Each permission can be chosen once.")
  .refine(avoidsReservedEventGrants, "That permission is not available yet.");

const presetName = z.string().trim().min(1, "Give the preset a name.").max(ROLE_NAME_MAX, `Keep the name to ${ROLE_NAME_MAX} characters.`);

export const createPresetSchema = z.object({ organisationSlug, name: presetName, permissions: presetPermissions }).strict();
export const updatePresetSchema = z.object({ organisationSlug, presetId: id, name: presetName, permissions: presetPermissions }).strict();
export const presetIdSchema = z.object({ organisationSlug, presetId: id }).strict();

/** Grants in the order the co-organiser chips show them. */
export function orderedGrants(values: readonly EventPermission[]): EventPermission[] {
  const wanted = new Set(values);
  return (Object.keys(EventPermission) as EventPermission[]).filter((permission) => wanted.has(permission));
}

/** Labels for a permission list, for diffs and audit-free summaries. */
export function permissionLabels(permissions: readonly OrgPermission[]): string[] {
  return permissions.map((permission) => ORG_PERMISSION_CATALOGUE[permission].label);
}
