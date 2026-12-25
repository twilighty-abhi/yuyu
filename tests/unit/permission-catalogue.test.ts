import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Membership, MembershipRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), notFound: vi.fn() }));

import {
  BUILT_IN_ROLE_PERMISSIONS,
  GRANTABLE_ORG_PERMISSIONS,
  ORG_PERMISSION_CATALOGUE,
  ORG_PERMISSION_GROUPS,
  ORG_PERMISSIONS,
  hasOrgPermission,
  isGrantableOrgPermission,
  isOrgPermission,
  orgPermissionsForRole,
  type OrgPermission,
} from "@/lib/permissionCatalogue";
import {
  canCreateEvent,
  canDeleteOrg,
  canManageApiAccess,
  canManageEmailTemplates,
  canManageEvents,
  canManageMembers,
  canManageWebhooks,
  canPublishEvents,
  isOrgAdmin,
} from "@/lib/permissions";

/*
 * The organisation permission matrix, written out by hand so a change to
 * lib/permissionCatalogue.ts must also change this table and the table in
 * docs/PERMISSIONS.md ("Organisation permission catalogue"). O = owner,
 * A = admin, M = member; `grantable` is whether a future custom role may
 * include it.
 */
const MATRIX: Record<OrgPermission, { roles: string; grantable: boolean }> = {
  "org.view": { roles: "OAM", grantable: true },
  "org.settings": { roles: "OA", grantable: true },
  "org.delete": { roles: "O", grantable: false },
  "org.transferOwnership": { roles: "O", grantable: false },
  "events.create": { roles: "OA", grantable: true },
  "events.manage": { roles: "OA", grantable: true },
  "events.publish": { roles: "OA", grantable: true },
  "events.collaborators": { roles: "OA", grantable: false },
  "guests.manage": { roles: "OA", grantable: true },
  "guests.email": { roles: "OA", grantable: true },
  "exports.attendees": { roles: "OA", grantable: true },
  "analytics.view": { roles: "OA", grantable: true },
  "members.invite": { roles: "OA", grantable: true },
  "members.remove": { roles: "OA", grantable: true },
  "members.roles": { roles: "O", grantable: false },
  "webhooks.manage": { roles: "OA", grantable: true },
  "api.manage": { roles: "O", grantable: false },
  "emailTemplates.manage": { roles: "OA", grantable: true },
};

const ROLE_LETTER: Record<MembershipRole, string> = { OWNER: "O", ADMIN: "A", MEMBER: "M" };
const ROLES = Object.keys(ROLE_LETTER) as MembershipRole[];

function membership(role: MembershipRole): Membership {
  return { id: `m_${role}`, userId: "user_1", organisationId: "org_1", role, createdAt: new Date(0) } as Membership;
}

describe("organisation permission catalogue", () => {
  it("lists exactly the pinned permissions, in display order", () => {
    expect(ORG_PERMISSIONS).toEqual(Object.keys(MATRIX));
  });

  it.each(ROLES)("gives the built-in %s role exactly the pinned permissions", (role) => {
    const expected = ORG_PERMISSIONS.filter((permission) => MATRIX[permission].roles.includes(ROLE_LETTER[role]));
    expect([...BUILT_IN_ROLE_PERMISSIONS[role]].sort()).toEqual([...expected].sort());
    expect(orgPermissionsForRole(role)).toBe(BUILT_IN_ROLE_PERMISSIONS[role]);
    for (const permission of ORG_PERMISSIONS) {
      expect(hasOrgPermission(membership(role), permission), `${role} ${permission}`).toBe(expected.includes(permission));
    }
  });

  it("gives a non-member no permission", () => {
    for (const permission of ORG_PERMISSIONS) {
      expect(hasOrgPermission(null, permission)).toBe(false);
      expect(hasOrgPermission(undefined, permission)).toBe(false);
    }
  });

  it("fails closed for a role this release does not know", () => {
    const unknown = { role: "AUDITOR" as unknown as MembershipRole };
    expect(orgPermissionsForRole(unknown.role).size).toBe(0);
    for (const permission of ORG_PERMISSIONS) expect(hasOrgPermission(unknown, permission)).toBe(false);
  });

  it("keeps roles nested: members within admins, admins within owners", () => {
    for (const permission of BUILT_IN_ROLE_PERMISSIONS.MEMBER) expect(BUILT_IN_ROLE_PERMISSIONS.ADMIN.has(permission)).toBe(true);
    for (const permission of BUILT_IN_ROLE_PERMISSIONS.ADMIN) expect(BUILT_IN_ROLE_PERMISSIONS.OWNER.has(permission)).toBe(true);
    expect(BUILT_IN_ROLE_PERMISSIONS.OWNER.size).toBe(ORG_PERMISSIONS.length);
  });

  it("marks the pinned permissions grantable and never grants an owner-only one", () => {
    for (const permission of ORG_PERMISSIONS) {
      const definition = ORG_PERMISSION_CATALOGUE[permission] as { grantable: boolean; notGrantableReason?: string };
      expect(definition.grantable, permission).toBe(MATRIX[permission].grantable);
      expect(isGrantableOrgPermission(permission)).toBe(MATRIX[permission].grantable);
      expect(GRANTABLE_ORG_PERMISSIONS.has(permission)).toBe(MATRIX[permission].grantable);
      if (!definition.grantable) expect(definition.notGrantableReason, permission).toBeTruthy();
      // Anything an admin cannot do is owner-only, and owner-only is never grantable.
      if (!BUILT_IN_ROLE_PERMISSIONS.ADMIN.has(permission)) expect(definition.grantable, permission).toBe(false);
    }
    for (const permission of ["org.delete", "org.transferOwnership", "api.manage", "members.roles"] as const) {
      expect(isGrantableOrgPermission(permission)).toBe(false);
    }
  });

  it("gives every permission a label, a description and a known group", () => {
    const labels = new Set<string>();
    for (const permission of ORG_PERMISSIONS) {
      const definition = ORG_PERMISSION_CATALOGUE[permission];
      expect(permission).toMatch(/^[a-z][a-zA-Z]*\.[a-z][a-zA-Z]*$/);
      expect(definition.label.trim()).not.toBe("");
      expect(definition.description.trim()).toMatch(/\.$/);
      expect(ORG_PERMISSION_GROUPS).toContain(definition.group);
      expect(labels.has(definition.label), definition.label).toBe(false);
      labels.add(definition.label);
    }
  });

  it("recognises catalogue ids only", () => {
    expect(isOrgPermission("events.manage")).toBe(true);
    expect(isOrgPermission("events.unknown")).toBe(false);
    expect(isOrgPermission("toString")).toBe(false);
    expect(isOrgPermission("__proto__")).toBe(false);
    expect(isOrgPermission(42)).toBe(false);
  });
});

describe("legacy permission helpers are catalogue wrappers with unchanged answers", () => {
  // What each helper answered before the catalogue existed.
  const LEGACY: Array<[string, (m: Membership | null) => boolean, (role: MembershipRole) => boolean]> = [
    ["canManageEvents", canManageEvents, isOrgAdmin],
    ["canCreateEvent", canCreateEvent, isOrgAdmin],
    ["canPublishEvents", canPublishEvents, isOrgAdmin],
    ["canManageWebhooks", canManageWebhooks, isOrgAdmin],
    ["canManageEmailTemplates", canManageEmailTemplates, isOrgAdmin],
    ["canManageMembers", canManageMembers, (role) => role === "OWNER"],
    ["canManageApiAccess", canManageApiAccess, (role) => role === "OWNER"],
    ["canDeleteOrg", canDeleteOrg, (role) => role === "OWNER"],
  ];

  it.each(LEGACY)("%s", (_name, helper, before) => {
    for (const role of ROLES) expect(helper(membership(role)), role).toBe(before(role));
    expect(helper(null)).toBe(false);
  });
});

describe("docs/PERMISSIONS.md", () => {
  const doc = readFileSync(resolve(__dirname, "../../docs/PERMISSIONS.md"), "utf8");
  const start = doc.indexOf("## Organisation permission catalogue");
  const end = doc.indexOf("\n## ", start + 1);
  const section = doc.slice(start, end === -1 ? undefined : end);
  const rows = section
    .split("\n")
    .filter((line) => /^\| `[^`]+` \|/.test(line))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));

  it("has the catalogue section", () => {
    expect(start).toBeGreaterThan(-1);
    expect(section).toContain("| Permission | Label | Owner | Admin | Member | Custom roles | Checked today by |");
  });

  it("lists every permission once, in catalogue order", () => {
    expect(rows.map((row) => row[0].replace(/`/g, ""))).toEqual(ORG_PERMISSIONS);
  });

  it("matches the catalogue's labels, roles and grantability", () => {
    for (const [id, label, owner, admin, member, custom, checkedBy] of rows) {
      const permission = id.replace(/`/g, "") as OrgPermission;
      const cell = (role: MembershipRole) => (BUILT_IN_ROLE_PERMISSIONS[role].has(permission) ? "Yes" : "—");
      expect(label, permission).toBe(ORG_PERMISSION_CATALOGUE[permission].label);
      expect([owner, admin, member], permission).toEqual([cell("OWNER"), cell("ADMIN"), cell("MEMBER")]);
      expect(custom, permission).toBe(isGrantableOrgPermission(permission) ? "Grantable" : "Never");
      expect(checkedBy, permission).not.toBe("");
    }
  });
});
