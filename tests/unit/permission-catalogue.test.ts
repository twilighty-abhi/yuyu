import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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
  canCreateEvents,
  canDeleteOrg,
  canManageApiAccess,
  canManageEmailTemplates,
  canManageEvents,
  canManageMembers,
  canManageRetention,
  canRemoveGuestData,
  canManageWebhooks,
  canPublishEvents,
} from "@/lib/permissions";

const isOrgAdmin = (role: MembershipRole) => role === "OWNER" || role === "ADMIN";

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
  "org.retention": { roles: "O", grantable: false },
  "org.transferOwnership": { roles: "O", grantable: false },
  "events.create": { roles: "OA", grantable: true },
  "events.manage": { roles: "OA", grantable: true },
  "events.publish": { roles: "OA", grantable: true },
  "events.collaborators": { roles: "OA", grantable: false },
  "guests.manage": { roles: "OA", grantable: true },
  "guests.email": { roles: "OA", grantable: true },
  "followers.email": { roles: "OA", grantable: true },
  "exports.attendees": { roles: "OA", grantable: true },
  "guests.removeData": { roles: "OA", grantable: false },
  "analytics.view": { roles: "OA", grantable: true },
  "members.invite": { roles: "OA", grantable: true },
  "members.remove": { roles: "OA", grantable: true },
  "members.roles": { roles: "O", grantable: false },
  "webhooks.manage": { roles: "OA", grantable: false },
  "api.manage": { roles: "O", grantable: false },
  "mcp.manage": { roles: "O", grantable: false },
  "emailTemplates.manage": { roles: "OA", grantable: true },
  "integrations.manage": { roles: "OA", grantable: false },
};

const ROLE_LETTER: Record<MembershipRole, string> = { OWNER: "O", ADMIN: "A", MEMBER: "M" };
const ROLES = Object.keys(ROLE_LETTER) as MembershipRole[];

function membership(role: MembershipRole): Membership & { customRole: null } {
  return { id: `m_${role}`, userId: "user_1", organisationId: "org_1", role, customRoleId: null, customRole: null, createdAt: new Date(0) };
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

  it("returns a plain boolean, so a refusal does not narrow the membership away", () => {
    const load = (role: MembershipRole | null) => (role ? membership(role) : null);
    const member = load("MEMBER");
    // With a type predicate, `member` would be `null` here and `.role` a compile error.
    if (!hasOrgPermission(member, "org.settings")) expect(member?.role).toBe("MEMBER");
    else throw new Error("a member must not hold org.settings");
  });

  it("fails closed for a role this release does not know", () => {
    const unknown = { role: "AUDITOR" as unknown as MembershipRole, organisationId: "org_1", customRole: null };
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
    for (const permission of ["org.delete", "org.retention", "org.transferOwnership", "api.manage", "mcp.manage", "members.roles"] as const) {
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
  const LEGACY: Array<[string, (m: ReturnType<typeof membership> | null) => boolean, (role: MembershipRole) => boolean]> = [
    ["canManageEvents", canManageEvents, isOrgAdmin],
    ["canCreateEvents", canCreateEvents, isOrgAdmin],
    ["canPublishEvents", canPublishEvents, isOrgAdmin],
    ["canManageWebhooks", canManageWebhooks, isOrgAdmin],
    ["canManageEmailTemplates", canManageEmailTemplates, isOrgAdmin],
    ["canManageMembers", canManageMembers, (role) => role === "OWNER"],
    ["canManageApiAccess", canManageApiAccess, (role) => role === "OWNER"],
    ["canDeleteOrg", canDeleteOrg, (role) => role === "OWNER"],
    // New with retention policies (roadmap 2.3): owner only from the start.
    ["canManageRetention", canManageRetention, (role) => role === "OWNER"],
    // Removing guests' details for good (an event's retention, an event group's removal): owners and admins, never a custom role.
    ["canRemoveGuestData", canRemoveGuestData, isOrgAdmin],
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
    expect(section).toContain("| Permission | Label | Owner | Admin | Member | Custom roles | Checked by |");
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

describe("direct organisation role checks are all listed (docs/PERMISSIONS.md)", () => {
  const root = resolve(__dirname, "../..");
  const doc = readFileSync(join(root, "docs/PERMISSIONS.md"), "utf8");
  const start = doc.indexOf("## Direct organisation role checks");
  const end = doc.indexOf("\n## ", start + 1);
  const section = doc.slice(start, end === -1 ? undefined : end);
  const listed = new Map(
    section
      .split("\n")
      .filter((line) => /^\| `[^`]+` \|/.test(line))
      .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()))
      .map(([file, permissions, what]) => [file.replace(/`/g, ""), { permissions, what }] as const),
  );

  // A direct test of the organisation role instead of hasOrgPermission.
  const DIRECT_CHECK = [
    /\bisOrgAdmin\(/,
    /\brequireOrgRole\(/,
    /\bguardOrgRole\(/,
    /\bhasRoleAtLeast\(/,
    /[!=]==\s*["'](?:OWNER|ADMIN)["']/,
    /["'](?:OWNER|ADMIN)["']\s*[!=]==/,
    /\bin:\s*\[\s*["'](?:OWNER|ADMIN)["']/,
  ];

  function sourceFiles(dir: string): string[] {
    return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
      return /\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [path] : [];
    });
  }

  const found = ["app", "components", "lib"]
    .flatMap(sourceFiles)
    .filter((path) => path !== join("lib", "permissionCatalogue.ts"))
    .filter((path) => {
      const source = readFileSync(join(root, path), "utf8");
      return DIRECT_CHECK.some((pattern) => pattern.test(source));
    })
    .map((path) => relative(".", path).split("\\").join("/"))
    .sort();

  it("has the section", () => {
    expect(start).toBeGreaterThan(-1);
    expect(section).toContain("| File | Permission | What it checks |");
    expect(found.length).toBeGreaterThan(0);
  });

  it("lists every file that checks the role directly", () => {
    expect(found.filter((file) => !listed.has(file))).toEqual([]);
  });

  it("lists no file that has stopped checking the role directly", () => {
    expect([...listed.keys()].filter((file) => !found.includes(file))).toEqual([]);
  });

  // Custom roles (6.3): a grantable permission enforced by a direct role
  // check would silently ignore custom roles, so every listed file is a
  // display label, a target rule or a helper.
  it("leaves only checks that need no permission (custom roles reach every grantable one)", () => {
    expect([...listed].filter(([, { permissions }]) => permissions !== "none").map(([file]) => file)).toEqual([]);
  });

  it("names a catalogue permission (or none) and a reason for every file", () => {
    for (const [file, { permissions, what }] of listed) {
      expect(what, file).toBeTruthy();
      if (permissions === "none") continue;
      const ids = permissions.split(",").map((id) => id.trim().replace(/`/g, ""));
      for (const id of ids) expect(isOrgPermission(id), `${file}: ${id}`).toBe(true);
    }
  });
});
