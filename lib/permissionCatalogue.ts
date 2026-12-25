import type { MembershipRole } from "@prisma/client";

/*
 * The organisation permission catalogue (docs/PERMISSIONS.md, "Organisation
 * permission catalogue"). Every organisation-level check is one entry here,
 * and the built-in roles are sets of entries that reproduce the rules the
 * dashboard has always enforced. Custom roles (roadmap item 6.3) will be
 * further sets drawn from the same catalogue, so adding them is a data change
 * rather than a rewrite of every check.
 *
 * Event collaborator grants (`EventPermission`) are a separate, per-event
 * model and are not part of this catalogue.
 *
 * This module is pure and type-only on Prisma, so client components may read
 * labels from it. It is never authorisation on its own in the browser: the
 * server re-checks every action.
 */

export const ORG_PERMISSION_GROUPS = ["organisation", "events", "guests", "insights", "people", "integrations"] as const;
export type OrgPermissionGroup = (typeof ORG_PERMISSION_GROUPS)[number];

export const ORG_PERMISSION_GROUP_LABELS: Record<OrgPermissionGroup, string> = {
  organisation: "Organisation",
  events: "Events",
  guests: "Guests",
  insights: "Insights",
  people: "People",
  integrations: "Integrations",
};

export type OrgPermissionDefinition = {
  /** Short name for the future roles screen. */
  label: string;
  /** One sentence describing what the permission allows. */
  description: string;
  group: OrgPermissionGroup;
  /**
   * Whether a future custom role may include it. Owner-only permissions are
   * never grantable, and neither is anything that would let its holder give
   * themselves more access, so no custom role can escalate.
   */
  grantable: boolean;
  /** Why a permission is not grantable; required when `grantable` is false. */
  notGrantableReason?: string;
};

/**
 * The catalogue. The key order is the display order. Each id is
 * `<area>.<action>`; ids are stable identifiers that future custom roles will
 * store, so never rename one once custom roles exist.
 */
export const ORG_PERMISSION_CATALOGUE = {
  "org.view": {
    label: "See the organisation",
    description: "Open the organisation dashboard, every event and series dashboard read-only, and the member list.",
    group: "organisation",
    grantable: true,
  },
  "org.settings": {
    label: "Edit organisation profile",
    description: "Change the organisation's name, description and logo, and open Settings.",
    group: "organisation",
    grantable: true,
  },
  "org.delete": {
    label: "Delete the organisation",
    description: "Delete the organisation with all its events, registrations and uploads.",
    group: "organisation",
    grantable: false,
    notGrantableReason: "Owner only.",
  },
  "org.retention": {
    label: "Set the retention policy",
    description: "Choose how long guests' personal details are kept after events end, before Yuyu removes them.",
    group: "organisation",
    grantable: false,
    notGrantableReason: "Owner only: it removes guests' data from every event.",
  },
  "org.transferOwnership": {
    label: "Hand over ownership",
    description: "Make another member the owner. Reserved: there is no screen for it yet.",
    group: "organisation",
    grantable: false,
    notGrantableReason: "Owner only.",
  },
  "events.create": {
    label: "Create events",
    description: "Create events, recurring series and event groups, and upload their cover images.",
    group: "events",
    grantable: true,
  },
  "events.manage": {
    label: "Manage every event",
    description:
      "Edit, clone and delete every event, series and event group, with their details, registration and feedback forms, certificates, judging, short links and door station, and act on every event as if holding every co-organiser grant.",
    group: "events",
    grantable: true,
  },
  "events.publish": {
    label: "Publish events",
    description: "Set events and event groups Live or Offline.",
    group: "events",
    grantable: true,
  },
  "events.collaborators": {
    label: "Manage co-organisers",
    description: "Invite co-organisers to events and series, change their grants and remove them.",
    group: "events",
    grantable: false,
    notGrantableReason: "Its holder could give themselves any co-organiser grant on any event.",
  },
  "guests.manage": {
    label: "Manage guests on every event",
    description: "Approve, decline, add, edit and remove registrations, manage invite lists and check guests in on every event.",
    group: "guests",
    grantable: true,
  },
  "guests.email": {
    label: "Email guests",
    description: "Send emails to an event's guests, ask them to confirm attendance and announce hackathon results.",
    group: "guests",
    grantable: true,
  },
  "exports.attendees": {
    label: "Export guest data",
    description: "Download the attendee, email, team, feedback and judging CSV files of every event.",
    group: "guests",
    grantable: true,
  },
  "analytics.view": {
    label: "View analytics",
    description: "Open organisation analytics and its CSV, compare events, and download event report PDFs.",
    group: "insights",
    grantable: true,
  },
  "members.invite": {
    label: "Invite members",
    description: "Create and revoke member invite links. New members always join with the Member role.",
    group: "people",
    grantable: true,
  },
  "members.remove": {
    label: "Remove members",
    description: "Remove people who have the Member role.",
    group: "people",
    grantable: true,
  },
  "members.roles": {
    label: "Change roles",
    description: "Change members' roles between Admin and Member, and remove admins.",
    group: "people",
    grantable: false,
    notGrantableReason: "Owner only; it could make its holder an admin.",
  },
  "webhooks.manage": {
    label: "Manage webhooks",
    description: "Add, edit, test and delete outgoing webhooks and read their delivery log.",
    group: "integrations",
    grantable: true,
  },
  "api.manage": {
    label: "Manage API access",
    description: "Create, rotate and revoke machine API clients and their credentials.",
    group: "integrations",
    grantable: false,
    notGrantableReason: "Owner only.",
  },
  "emailTemplates.manage": {
    label: "Design emails",
    description: "Edit, preview, test and reset the organisation's email templates.",
    group: "integrations",
    grantable: true,
  },
} as const satisfies Record<string, OrgPermissionDefinition>;

export type OrgPermission = keyof typeof ORG_PERMISSION_CATALOGUE;

export const ORG_PERMISSIONS = Object.keys(ORG_PERMISSION_CATALOGUE) as OrgPermission[];

const ADMIN_PERMISSIONS: readonly OrgPermission[] = [
  "org.view",
  "org.settings",
  "events.create",
  "events.manage",
  "events.publish",
  "events.collaborators",
  "guests.manage",
  "guests.email",
  "exports.attendees",
  "analytics.view",
  "members.invite",
  "members.remove",
  "webhooks.manage",
  "emailTemplates.manage",
];

const OWNER_ONLY_PERMISSIONS: readonly OrgPermission[] = ["org.delete", "org.retention", "org.transferOwnership", "members.roles", "api.manage"];

/**
 * What each built-in role may do. These reproduce the long-standing rules
 * exactly: owners do everything, admins everything except the owner-only
 * permissions, and members only see the organisation.
 */
export const BUILT_IN_ROLE_PERMISSIONS: Readonly<Record<MembershipRole, ReadonlySet<OrgPermission>>> = Object.freeze({
  OWNER: new Set<OrgPermission>([...ADMIN_PERMISSIONS, ...OWNER_ONLY_PERMISSIONS]),
  ADMIN: new Set<OrgPermission>(ADMIN_PERMISSIONS),
  MEMBER: new Set<OrgPermission>(["org.view"]),
});

/** Permissions a future custom role may include. */
export const GRANTABLE_ORG_PERMISSIONS: ReadonlySet<OrgPermission> = new Set(
  ORG_PERMISSIONS.filter((permission) => ORG_PERMISSION_CATALOGUE[permission].grantable),
);

export function isOrgPermission(value: unknown): value is OrgPermission {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ORG_PERMISSION_CATALOGUE, value);
}

export function isGrantableOrgPermission(permission: OrgPermission): boolean {
  return GRANTABLE_ORG_PERMISSIONS.has(permission);
}

/** The permissions a built-in role holds. */
export function orgPermissionsForRole(role: MembershipRole): ReadonlySet<OrgPermission> {
  return BUILT_IN_ROLE_PERMISSIONS[role] ?? new Set<OrgPermission>();
}

/**
 * Whether a membership holds an organisation permission. No membership (a
 * non-member, including a co-organiser who is not a member) holds none.
 * Read the membership from the database for every request, never from a
 * session token, so a role change applies at once.
 *
 * A plain boolean rather than a type predicate: a predicate would also
 * narrow the false branch to "no membership", which breaks the common
 * "member sees it read-only, outsider gets not found" pattern.
 */
export function hasOrgPermission(membership: { role: MembershipRole } | null | undefined, permission: OrgPermission): boolean {
  if (!membership) return false;
  return orgPermissionsForRole(membership.role).has(permission);
}
