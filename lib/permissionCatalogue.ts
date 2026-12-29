import type { EventPermission, MembershipRole } from "@prisma/client";

/*
 * The organisation permission catalogue (docs/PERMISSIONS.md, "Organisation
 * permission catalogue"). Every organisation-level check is one entry here,
 * and the built-in roles are sets of entries that reproduce the rules the
 * dashboard has always enforced. Custom roles (`OrganisationRole`,
 * docs/PERMISSIONS.md#custom-roles) are further sets drawn from the same
 * catalogue: a MEMBER holding an active custom role in the same organisation
 * holds `org.view` plus the role's grantable permissions.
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
  /** Short name for the roles screen. */
  label: string;
  /** One sentence describing what the permission allows. */
  description: string;
  group: OrgPermissionGroup;
  /**
   * Whether a custom role may include it. Owner-only permissions are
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
    description: "Send emails and push notifications to an event's guests, ask them to confirm attendance and announce hackathon results.",
    group: "guests",
    grantable: true,
  },
  "followers.email": {
    label: "Email followers",
    description: "Email the organisation's followers about a new live event that is listed publicly, at most once per event. Never shows who follows.",
    group: "guests",
    grantable: true,
  },
  "exports.attendees": {
    label: "Export guest data",
    description: "Download the attendee, email, team, feedback and judging CSV files of every event.",
    group: "guests",
    grantable: true,
  },
  "guests.removeData": {
    label: "Remove guests' personal details",
    description: "Set a shorter retention period for one event, and remove an ended event group's guardian details and answers. Removed details can't be restored.",
    group: "guests",
    grantable: false,
    notGrantableReason: "Owners and admins only: it removes guests' details for good.",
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
    grantable: false,
    notGrantableReason: "Owners and admins only: it sends registration events to an address its holder chooses.",
  },
  "api.manage": {
    label: "Manage API access",
    description: "Create, rotate and revoke machine API clients and their credentials.",
    group: "integrations",
    grantable: false,
    notGrantableReason: "Owner only.",
  },
  "mcp.manage": {
    label: "Manage AI assistants (MCP)",
    description: "Turn MCP access for AI assistants on or off and choose which tool groups they may use.",
    group: "integrations",
    grantable: false,
    notGrantableReason: "Owner only: it lets AI assistants read the organisation's data.",
  },
  "emailTemplates.manage": {
    label: "Design emails",
    description: "Edit, preview, test and reset the organisation's email templates.",
    group: "integrations",
    grantable: true,
  },
  "integrations.manage": {
    label: "Manage integrations",
    description: "Connect Google Sheets or Notion, choose what each event copies there, resync and disconnect. Copies guests' details outside Yuyu.",
    group: "integrations",
    grantable: false,
    notGrantableReason: "Owners and admins only: it copies guests' details to a service outside Yuyu.",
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
  "followers.email",
  "exports.attendees",
  "guests.removeData",
  "analytics.view",
  "members.invite",
  "members.remove",
  "webhooks.manage",
  "emailTemplates.manage",
  "integrations.manage",
];

const OWNER_ONLY_PERMISSIONS: readonly OrgPermission[] = ["org.delete", "org.retention", "org.transferOwnership", "members.roles", "api.manage", "mcp.manage"];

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

/** Permissions a custom role may include. */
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
 * Only known, grantable ids, once each, in catalogue order. Used to clean a
 * custom role's stored list before it grants anything, so an id removed from
 * the catalogue, a non-grantable id written straight into the database, or a
 * typo grants nothing.
 */
export function grantableOrgPermissions(values: readonly unknown[] | null | undefined): OrgPermission[] {
  if (!values || values.length === 0) return [];
  const wanted = new Set(values.filter((value): value is OrgPermission => isOrgPermission(value) && isGrantableOrgPermission(value)));
  return ORG_PERMISSIONS.filter((permission) => wanted.has(permission));
}

/** The part of an `OrganisationRole` row that decides access. */
export type CustomRoleGrant = {
  organisationId: string;
  permissions: readonly string[];
  archivedAt: Date | null;
};

/** Prisma `select` for `CustomRoleGrant`; include it wherever a membership decides access. */
export const CUSTOM_ROLE_GRANT_SELECT = { select: { organisationId: true, permissions: true, archivedAt: true } } as const;

/**
 * What decides a membership's organisation permissions. `customRole` is a
 * required key so a membership loaded without its custom role is a type
 * error rather than a silent refusal: select it with
 * `CUSTOM_ROLE_GRANT_SELECT`.
 */
export type OrgPermissionSubject = {
  role: MembershipRole;
  organisationId: string;
  customRole: CustomRoleGrant | null;
};

const MEMBER_BASE: ReadonlySet<OrgPermission> = new Set<OrgPermission>(["org.view"]);

/**
 * Every organisation permission a membership holds. Owners and admins hold
 * their fixed sets whatever is stored. A member holds `org.view`, plus the
 * grantable permissions of their custom role when it is active and belongs
 * to the same organisation. No membership holds nothing. Read the membership
 * from the database for every request, never from a session token, so a
 * change applies at once.
 */
export function orgPermissionsFor(membership: OrgPermissionSubject | null | undefined): ReadonlySet<OrgPermission> {
  if (!membership) return new Set<OrgPermission>();
  if (membership.role !== "MEMBER") return orgPermissionsForRole(membership.role);
  const custom = membership.customRole;
  if (!custom || custom.archivedAt || custom.organisationId !== membership.organisationId) return MEMBER_BASE;
  const extra = grantableOrgPermissions(custom.permissions);
  if (extra.length === 0) return MEMBER_BASE;
  return new Set<OrgPermission>([...MEMBER_BASE, ...extra]);
}

/**
 * Whether a membership holds an organisation permission. No membership (a
 * non-member, including a co-organiser who is not a member) holds none.
 *
 * A plain boolean rather than a type predicate: a predicate would also
 * narrow the false branch to "no membership", which breaks the common
 * "member sees it read-only, outsider gets not found" pattern.
 */
export function hasOrgPermission(membership: OrgPermissionSubject | null | undefined, permission: OrgPermission): boolean {
  return orgPermissionsFor(membership).has(permission);
}

/** Whether a membership holds at least one of the permissions. */
export function hasAnyOrgPermission(membership: OrgPermissionSubject | null | undefined, permissions: readonly OrgPermission[]): boolean {
  const held = orgPermissionsFor(membership);
  return permissions.some((permission) => held.has(permission));
}

/**
 * Organisation permissions that stand in for an event co-organiser grant on
 * every event and series of the organisation. `events.manage` covers every
 * grant ("act on every event as if holding every co-organiser grant");
 * `guests.manage` covers the guest-facing ones. The CSV downloads are not
 * covered: they need `exports.attendees`, or the real grant on that event.
 */
export const ORG_PERMISSIONS_COVERING_GRANT: Readonly<Record<EventPermission, readonly OrgPermission[]>> = Object.freeze({
  EDIT_DETAILS: ["events.manage"],
  MANAGE_REGISTRATIONS: ["events.manage", "guests.manage"],
  MANAGE_INVITATIONS: ["events.manage", "guests.manage"],
  CHECK_IN: ["events.manage", "guests.manage"],
  PUBLISH_AND_SCHEDULE: ["events.manage"],
  JUDGE: ["events.manage"],
  // Proposal review (docs/SPEAKER_CALL.md): owners and admins run the call and see every review.
  REVIEW_PROPOSALS: ["events.manage"],
  MANAGE_SPONSORS: ["events.manage"],
  // Speaker portal (docs/SPEAKER_PORTAL.md): speakers' private addresses, answers, slides and tickets.
  MANAGE_SPEAKERS: ["events.manage"],
  // Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): the shift rota, not the guest list.
  MANAGE_VOLUNTEERS: ["events.manage"],
});

/**
 * Event grants that exist in the database enum but cannot be given to anyone
 * yet: co-organiser invites, grant changes and presets refuse them, so no row
 * can hold one. Empty today: `REVIEW_PROPOSALS` (roadmap 4.4) became
 * assignable with the proposal review workspace (docs/SPEAKER_CALL.md). Keep
 * the list for the next grant that ships its enum value before its screen.
 */
export const RESERVED_EVENT_GRANTS: readonly EventPermission[] = Object.freeze([] satisfies EventPermission[]);

/** Whether a set of event grants avoids every reserved grant. */
export function avoidsReservedEventGrants(grants: readonly EventPermission[]): boolean {
  return !grants.some((grant) => RESERVED_EVENT_GRANTS.includes(grant));
}

/** Whether organisation permissions stand in for one co-organiser grant. */
export function orgPermissionsCoverGrant(held: ReadonlySet<OrgPermission>, grant: EventPermission): boolean {
  return (ORG_PERMISSIONS_COVERING_GRANT[grant] ?? []).some((permission) => held.has(permission));
}

/**
 * Settings pages a permission opens. The Settings segment admits anyone
 * holding at least one; each page and section then checks its own.
 */
export const ORG_SETTINGS_PERMISSIONS: readonly OrgPermission[] = [
  "org.settings",
  "webhooks.manage",
  "emailTemplates.manage",
  "api.manage",
  "mcp.manage",
  "members.roles",
  "events.collaborators",
];

/** What a change of permission set adds and removes, in catalogue order. */
export function diffOrgPermissions(
  before: Iterable<OrgPermission>,
  after: Iterable<OrgPermission>,
): { gained: OrgPermission[]; lost: OrgPermission[] } {
  const from = new Set(before);
  const to = new Set(after);
  return {
    gained: ORG_PERMISSIONS.filter((permission) => to.has(permission) && !from.has(permission)),
    lost: ORG_PERMISSIONS.filter((permission) => from.has(permission) && !to.has(permission)),
  };
}
