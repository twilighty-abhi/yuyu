import { EventPermission, type MembershipRole } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  BUILT_IN_ROLE_PERMISSIONS,
  GRANTABLE_ORG_PERMISSIONS,
  ORG_PERMISSIONS,
  ORG_PERMISSIONS_COVERING_GRANT,
  diffOrgPermissions,
  grantableOrgPermissions,
  hasAnyOrgPermission,
  orgPermissionsCoverGrant,
  orgPermissionsFor,
  type CustomRoleGrant,
  type OrgPermission,
} from "@/lib/permissionCatalogue";
import { createRoleSchema, customRolePermissionsSchema, isReservedRoleName, orderedGrants, updateRoleSchema } from "@/lib/organisationRoleRules";
import { eventCapabilities, seriesCapabilities } from "@/lib/eventDashboard/capabilities";
import { eventPermissionsFor } from "@/lib/mobile/permissions";
import { canRemoveMemberTarget, customRoleIsActive, memberRemovalRefusal } from "@/lib/memberRemoval";
import { buildAttendeeScope, seesEventRegistrations, seesFeedbackAuthors } from "@/lib/dashboardAttendeeScope";

const ORG = "org_1";

function role(permissions: string[], overrides: Partial<CustomRoleGrant> = {}): CustomRoleGrant {
  return { organisationId: ORG, permissions, archivedAt: null, ...overrides };
}

function member(customRole: CustomRoleGrant | null, membershipRole: MembershipRole = "MEMBER") {
  return { role: membershipRole, organisationId: ORG, customRole };
}

const sorted = (values: Iterable<OrgPermission>) => [...values].sort();

describe("custom role permissions (orgPermissionsFor)", () => {
  it("gives a member org.view plus the role's grantable permissions", () => {
    const held = orgPermissionsFor(member(role(["guests.manage", "exports.attendees"])));
    expect(sorted(held)).toEqual(sorted(["org.view", "guests.manage", "exports.attendees"]));
  });

  it("never grants an owner-only or escalating permission, even when stored", () => {
    const stored = ["members.roles", "api.manage", "org.delete", "org.transferOwnership", "events.collaborators", "events.publish"];
    const held = orgPermissionsFor(member(role(stored)));
    expect(sorted(held)).toEqual(sorted(["org.view", "events.publish"]));
    for (const permission of held) expect(BUILT_IN_ROLE_PERMISSIONS.ADMIN.has(permission)).toBe(true);
  });

  it("ignores unknown ids and prototype keys", () => {
    expect(sorted(orgPermissionsFor(member(role(["events.unknown", "__proto__", "toString", ""]))))).toEqual(["org.view"]);
  });

  it("grants nothing extra for an archived role or a role of another organisation", () => {
    expect(sorted(orgPermissionsFor(member(role(["guests.manage"], { archivedAt: new Date() }))))).toEqual(["org.view"]);
    expect(sorted(orgPermissionsFor(member(role(["guests.manage"], { organisationId: "org_2" }))))).toEqual(["org.view"]);
  });

  it("leaves owners and admins on their fixed sets whatever is stored", () => {
    const narrow = role(["org.view"]);
    expect(orgPermissionsFor(member(narrow, "ADMIN"))).toBe(BUILT_IN_ROLE_PERMISSIONS.ADMIN);
    expect(orgPermissionsFor(member(narrow, "OWNER"))).toBe(BUILT_IN_ROLE_PERMISSIONS.OWNER);
  });

  it("can never reach more than an admin with every grantable permission", () => {
    const everything = orgPermissionsFor(member(role([...ORG_PERMISSIONS])));
    for (const permission of everything) expect(BUILT_IN_ROLE_PERMISSIONS.ADMIN.has(permission)).toBe(true);
    expect(everything.has("events.collaborators")).toBe(false);
    expect(everything.size).toBe(GRANTABLE_ORG_PERMISSIONS.size);
  });

  it("answers any-of checks", () => {
    const holder = member(role(["emailTemplates.manage"]));
    expect(hasAnyOrgPermission(holder, ["org.settings", "emailTemplates.manage"])).toBe(true);
    expect(hasAnyOrgPermission(holder, ["org.settings", "api.manage"])).toBe(false);
    expect(hasAnyOrgPermission(null, ["org.view"])).toBe(false);
  });
});

describe("custom role rules", () => {
  it("keeps grantable ids once each, in catalogue order", () => {
    expect(grantableOrgPermissions(["guests.email", "org.settings", "guests.email", "api.manage"])).toEqual(["org.settings", "guests.email"]);
    expect(grantableOrgPermissions(null)).toEqual([]);
  });

  it("never grants webhooks or guest-data removal, even from a role saved before they stopped being grantable", () => {
    // A webhook sends registration events wherever its holder points it; removal can't be undone.
    const stored = orgPermissionsFor(member(role(["webhooks.manage", "guests.removeData", "guests.email"])));
    expect(sorted(stored)).toEqual(["guests.email", "org.view"]);
    expect(grantableOrgPermissions(["webhooks.manage", "guests.removeData"])).toEqual([]);
    const refused = customRolePermissionsSchema.safeParse(["webhooks.manage"]);
    expect(refused.success).toBe(false);
    if (!refused.success) expect(refused.error.issues[0].message).toBe("Manage webhooks can't be given to a custom role.");
  });

  it("refuses non-grantable and unknown permissions by name", () => {
    const refused = customRolePermissionsSchema.safeParse(["guests.manage", "members.roles"]);
    expect(refused.success).toBe(false);
    if (!refused.success) expect(refused.error.issues[0].message).toBe("Change roles can't be given to a custom role.");
    expect(customRolePermissionsSchema.safeParse(["events.unknown"]).success).toBe(false);
    expect(customRolePermissionsSchema.parse(["guests.email", "org.settings"])).toEqual(["org.settings", "guests.email"]);
  });

  it("refuses names that read as a built-in role, empty names and long text", () => {
    expect(isReservedRoleName(" Admin ")).toBe(true);
    expect(isReservedRoleName("Volunteer lead")).toBe(false);
    const base = { organisationSlug: "org", description: "", permissions: [] };
    expect(createRoleSchema.safeParse({ ...base, name: "Owner" }).success).toBe(false);
    expect(createRoleSchema.safeParse({ ...base, name: "  " }).success).toBe(false);
    expect(createRoleSchema.safeParse({ ...base, name: "x".repeat(61) }).success).toBe(false);
    expect(createRoleSchema.safeParse({ ...base, name: "Door manager", description: "y".repeat(301) }).success).toBe(false);
    expect(createRoleSchema.safeParse({ ...base, name: "Door manager", extra: true }).success).toBe(false);
    expect(createRoleSchema.parse({ ...base, name: " Door manager " }).name).toBe("Door manager");
  });

  it("needs the version the editor opened", () => {
    const input = { organisationSlug: "org", roleId: "role_1", name: "Comms", description: "", permissions: ["guests.email"] };
    expect(updateRoleSchema.safeParse(input).success).toBe(false);
    expect(updateRoleSchema.safeParse({ ...input, expectedUpdatedAt: "2027-02-04T10:00:00.000Z" }).success).toBe(true);
  });

  it("orders preset grants like the co-organiser chips", () => {
    expect(orderedGrants([EventPermission.CHECK_IN, EventPermission.EDIT_DETAILS])).toEqual([EventPermission.EDIT_DETAILS, EventPermission.CHECK_IN]);
  });

  it("diffs who gains or loses what", () => {
    expect(diffOrgPermissions(["org.view", "guests.manage"], ["org.view", "guests.email", "org.settings"])).toEqual({
      gained: ["org.settings", "guests.email"],
      lost: ["guests.manage"],
    });
  });
});

describe("organisation permissions standing in for co-organiser grants", () => {
  it("lets events.manage cover every grant and guests.manage only the guest grants", () => {
    const manage = new Set<OrgPermission>(["events.manage"]);
    const guests = new Set<OrgPermission>(["guests.manage"]);
    for (const grant of Object.values(EventPermission)) expect(orgPermissionsCoverGrant(manage, grant)).toBe(true);
    expect(Object.values(EventPermission).filter((grant) => orgPermissionsCoverGrant(guests, grant)).sort()).toEqual(
      [EventPermission.CHECK_IN, EventPermission.MANAGE_INVITATIONS, EventPermission.MANAGE_REGISTRATIONS].sort(),
    );
    expect(Object.keys(ORG_PERMISSIONS_COVERING_GRANT).sort()).toEqual(Object.values(EventPermission).sort());
  });

  it("matches the built-in roles: admins covered, members not", () => {
    for (const grant of Object.values(EventPermission)) {
      expect(orgPermissionsCoverGrant(BUILT_IN_ROLE_PERMISSIONS.ADMIN, grant)).toBe(true);
      expect(orgPermissionsCoverGrant(BUILT_IN_ROLE_PERMISSIONS.MEMBER, grant)).toBe(false);
    }
  });
});

describe("event dashboard capabilities for custom roles", () => {
  const set = (...permissions: OrgPermission[]) => new Set<OrgPermission>(["org.view", ...permissions]);

  it("gives guests.manage the guest controls and nothing organisation-level", () => {
    const can = eventCapabilities(set("guests.manage"), []);
    expect(can).toMatchObject({ isAdmin: false, canManageRegistrations: true, canManageInvitations: true, canCheckIn: true, canCheckInToLists: true, canViewAnalytics: true });
    expect(can).toMatchObject({ canExportAttendees: false, canEditPageContent: false, canManageSchedule: false, canPublish: false, canSendEmails: false, canManageCollaborators: false, canJudge: false, isJudgeOnly: false, canManageSponsors: false, canManageSpeakers: false });
  });

  it("opens CSV downloads with exports.attendees or the real grant only", () => {
    expect(eventCapabilities(set("exports.attendees"), []).canExportAttendees).toBe(true);
    expect(eventCapabilities(set("events.manage"), []).canExportAttendees).toBe(false);
    expect(eventCapabilities(set(), [EventPermission.MANAGE_REGISTRATIONS]).canExportAttendees).toBe(true);
  });

  it("gives events.manage every grant-driven control but not publishing, emails, reports or co-organisers", () => {
    const can = eventCapabilities(set("events.manage"), []);
    expect(can).toMatchObject({ isAdmin: true, canEditPageContent: true, canManageSchedule: true, canCheckIn: true, canEditEventDetails: true, canManageFeedback: true, canJudge: true, canManageJudging: true, canManageSponsors: true, canManageSpeakers: true });
    expect(can).toMatchObject({ canPublish: false, canSendEmails: false, canDownloadReports: false, canCompareEvents: false, canCloneEvent: false, canManageCollaborators: false });
    expect(eventCapabilities(set("events.manage", "events.create"), []).canCloneEvent).toBe(true);
  });

  it("maps the single organisation permissions to their controls", () => {
    expect(eventCapabilities(set("events.publish"), []).canPublish).toBe(true);
    expect(eventCapabilities(set("guests.email"), []).canSendEmails).toBe(true);
    expect(eventCapabilities(set("analytics.view"), [])).toMatchObject({ canDownloadReports: true, canCompareEvents: true, canViewAnalytics: false });
    expect(seriesCapabilities(set("guests.manage"), [])).toMatchObject({ canManageRegistrations: true, canManageInvitations: true, canEditSeries: false });
  });

  it("still treats a custom role holder as a member, never judge-only", () => {
    expect(eventCapabilities(set(), [EventPermission.JUDGE]).isJudgeOnly).toBe(false);
  });

  it("gives the same answers through a role name or its permission set", () => {
    for (const roleName of ["OWNER", "ADMIN", "MEMBER"] as const) {
      expect(eventCapabilities(BUILT_IN_ROLE_PERMISSIONS[roleName], [])).toEqual(eventCapabilities(roleName, []));
      expect(seriesCapabilities(BUILT_IN_ROLE_PERMISSIONS[roleName], [EventPermission.CHECK_IN])).toEqual(seriesCapabilities(roleName, [EventPermission.CHECK_IN]));
    }
  });
});

describe("mobile flags for custom roles", () => {
  it("follow the same permissions as the web", () => {
    expect(eventPermissionsFor(new Set<OrgPermission>(["org.view", "guests.manage"]), [])).toEqual({
      checkIn: true,
      manageRegistrations: true,
      sendEmails: false,
      schedule: false,
      manageFeedback: false,
      manageRegistrationWindow: false,
      judge: false,
    });
    expect(eventPermissionsFor(new Set<OrgPermission>(["guests.email", "events.publish"]), [])).toMatchObject({ sendEmails: true, manageRegistrationWindow: true, checkIn: false });
    expect(eventPermissionsFor(BUILT_IN_ROLE_PERMISSIONS.ADMIN, [], { submissionsEnabled: true })).toEqual(eventPermissionsFor(true, [], { submissionsEnabled: true }));
  });
});

describe("removing members (lib/memberRemoval.ts)", () => {
  const owner = member(null, "OWNER");
  const admin = member(null, "ADMIN");
  const remover = member(role(["members.remove"]));
  const plainMember = { role: "MEMBER" as const, customRoleActive: false };
  const roleHolder = { role: "MEMBER" as const, customRoleActive: true };

  it("keeps the owner and admin rules", () => {
    expect(canRemoveMemberTarget(owner, { role: "ADMIN", customRoleActive: false })).toBe(true);
    expect(canRemoveMemberTarget(owner, roleHolder)).toBe(true);
    expect(canRemoveMemberTarget(admin, roleHolder)).toBe(true);
    expect(canRemoveMemberTarget(admin, { role: "ADMIN", customRoleActive: false })).toBe(false);
    expect(canRemoveMemberTarget(admin, { role: "OWNER", customRoleActive: false })).toBe(false);
  });

  it("lets a custom role with members.remove remove plain members only", () => {
    expect(canRemoveMemberTarget(remover, plainMember)).toBe(true);
    expect(canRemoveMemberTarget(remover, roleHolder)).toBe(false);
    expect(canRemoveMemberTarget(remover, { role: "ADMIN", customRoleActive: false })).toBe(false);
    expect(canRemoveMemberTarget(member(role(["members.invite"])), plainMember)).toBe(false);
    expect(canRemoveMemberTarget(member(null), plainMember)).toBe(false);
  });

  it("explains a refusal", () => {
    expect(memberRemovalRefusal(remover, member(role(["guests.email"])))).toBe("You can only remove members who don't have a custom role.");
    expect(memberRemovalRefusal(remover, member(role(["guests.email"], { archivedAt: new Date() })))).toBeNull();
    expect(memberRemovalRefusal(admin, member(null, "OWNER"))).toBe("Cannot remove the organisation owner.");
    expect(customRoleIsActive(member(role([]), "MEMBER"))).toBe(true);
  });
});

describe("dashboard attendee scope for custom roles", () => {
  it("shows registrations to guests.manage but feedback authors only to events.manage", () => {
    const scope = buildAttendeeScope([{ role: "MEMBER", organisationId: ORG, permissions: new Set<OrgPermission>(["org.view", "guests.manage"]) }], []);
    expect(seesEventRegistrations(scope, { id: "event_1", organisationId: ORG })).toBe(true);
    expect(seesFeedbackAuthors(scope, ORG)).toBe(false);
    const manager = buildAttendeeScope([{ role: "MEMBER", organisationId: ORG, permissions: new Set<OrgPermission>(["org.view", "events.manage"]) }], []);
    expect(seesFeedbackAuthors(manager, ORG)).toBe(true);
  });
});
