import { EventPermission, type MembershipRole } from "@prisma/client";
import { hasNonJudgePermission, judgingPermissionsFor } from "@/lib/judgingPermissions";
import { orgPermissionsCoverGrant, orgPermissionsForRole, type OrgPermission } from "@/lib/permissionCatalogue";

/*
 * The single source of truth for what the event and series dashboards show.
 * Each flag mirrors the server check of the action or route behind the
 * control (see docs/PERMISSIONS.md). The flags only decide visibility: every
 * Server Action and route handler re-checks access itself.
 *
 * Pure and dependency-free so it can be unit tested for every role and grant.
 */

export type EventCapabilities = {
  /** Holds `events.manage` (owners, admins, or a custom role with it): every co-organiser grant on every event. */
  isAdmin: boolean;
  /** Guest list, approvals, manual add/edit/remove, and registration numbers (`MANAGE_REGISTRATIONS`). */
  canManageRegistrations: boolean;
  /** Attendee CSV (`/api/exports/events/:eventId/attendees`). */
  canExportAttendees: boolean;
  /** Analytics tab: registration numbers. */
  canViewAnalytics: boolean;
  /** Event and series invite lists (`MANAGE_INVITATIONS`). */
  canManageInvitations: boolean;
  /** Check-in desk, scanner, offline roster, undo check-in and badge printing (`CHECK_IN`). */
  canCheckIn: boolean;
  /** Check guests into or out of custom check-in lists (`CHECK_IN`, the same rule as entry check-in). */
  canCheckInToLists: boolean;
  /** Create, rename, reorder, archive and restore custom check-in lists (`EDIT_DETAILS`). */
  canManageCheckInLists: boolean;
  /** Venue station PIN: on, reveal, rotate, off. */
  canManageCheckInStation: boolean;
  /** Event page content: page settings, highlights, speakers, sponsors, resources, FAQs (`EDIT_DETAILS`). */
  canEditPageContent: boolean;
  /** The Details form (`updateEvent`): title, dates, venue, capacity, privacy, discovery, registration window, cover. */
  canEditEventDetails: boolean;
  /** Registration form questions. */
  canEditRegistrationForm: boolean;
  /** Programme schedule: tracks, sessions, live delays (`PUBLISH_AND_SCHEDULE`). */
  canManageSchedule: boolean;
  /** Set the event Live (`publishEvent`, `canPublishEvents`). */
  canPublish: boolean;
  /** Create or regenerate the short link. */
  canManageShortLink: boolean;
  /** Broadcast emails to guests. */
  canSendEmails: boolean;
  /** Feedback form, feedback settings and the certificate builder. */
  canManageFeedback: boolean;
  /** Feedback responses and the feedback CSV. */
  canViewFeedbackResponses: boolean;
  /** Post-event PDF reports (`analytics.view`). */
  canDownloadReports: boolean;
  /** "Compared with your other events" on the Analytics tab: organisation-wide numbers (`analytics.view`). */
  canCompareEvents: boolean;
  /** Event → Settings → Retention: a shorter retention period (`events.manage` and `guests.removeData`, owners and admins). */
  canSetEventRetention: boolean;
  /** Change the event address (`updateEventSlug`). */
  canChangeEventAddress: boolean;
  canCloneEvent: boolean;
  /** Embed snippets in Settings and the Overview shortcut to them. */
  canEmbedEvent: boolean;
  canDeleteEvent: boolean;
  /** Co-organiser invites, grants and removal. */
  canManageCollaborators: boolean;
  /** Volunteer shifts: the shift board, assignments, shift check-in, hours CSV and shift emails (`MANAGE_VOLUNTEERS`, docs/VOLUNTEER_SHIFTS.md). */
  canManageVolunteers: boolean;
  /** Judging workspace: org owner/admin or a `JUDGE` collaborator (docs/HACKATHON.md). */
  canJudge: boolean;
  /** Event page · Sponsors: the sponsor portal (`MANAGE_SPONSORS`, docs/SPONSOR_PORTAL.md). */
  canManageSponsors: boolean;
  /** Event page · Speakers: the speaker portal (`MANAGE_SPEAKERS`, docs/SPEAKER_PORTAL.md). */
  canManageSpeakers: boolean;
  /** Judging settings, rubric, assignments, awards, and results: org owner/admin only. */
  canManageJudging: boolean;
  /**
   * A non-member collaborator whose only grant is `JUDGE`. The page shows
   * nothing but the judging workspace: no overview data, guests, page editor,
   * emails, check-in, feedback, analytics, or settings.
   */
  isJudgeOnly: boolean;
  /** Proposal review pages: `events.manage` or the event's `REVIEW_PROPOSALS` grant (docs/SPEAKER_CALL.md). */
  canReviewProposals: boolean;
  /**
   * A non-member collaborator whose grants are only isolated ones
   * (`REVIEW_PROPOSALS`, perhaps with `JUDGE`) and include `REVIEW_PROPOSALS`.
   * Like `isJudgeOnly`, the page shows only the isolated workspaces.
   */
  isReviewerOnly: boolean;
};

export type SeriesCapabilities = {
  isAdmin: boolean;
  /** Series details form, including deleting the series (`updateEventSeriesMeta`, `deleteEventSeries`). */
  canEditSeries: boolean;
  canManageInvitations: boolean;
  canManageSchedule: boolean;
  canManageRegistrations: boolean;
  canDownloadReports: boolean;
};

/**
 * The viewer's organisation side: a built-in role (shorthand for its fixed
 * set), the permission set from `orgPermissionsFor(membership)` (custom
 * roles), or null/undefined for a collaborator who is not a member.
 */
export type OrgViewer = MembershipRole | ReadonlySet<OrgPermission> | null | undefined;

function orgSide(viewer: OrgViewer): { held: ReadonlySet<OrgPermission>; isMember: boolean } {
  if (viewer == null) return { held: new Set<OrgPermission>(), isMember: false };
  if (typeof viewer === "string") return { held: orgPermissionsForRole(viewer), isMember: true };
  return { held: viewer, isMember: viewer.has("org.view") };
}

function access(viewer: OrgViewer, grant: readonly EventPermission[] | null | undefined) {
  const { held, isMember } = orgSide(viewer);
  const isAdmin = held.has("events.manage");
  // An organisation permission stands in for a grant on every event (ORG_PERMISSIONS_COVERING_GRANT).
  const has = (permission: EventPermission) => orgPermissionsCoverGrant(held, permission) || Boolean(grant?.includes(permission));
  const org = (permission: OrgPermission) => held.has(permission);
  return { isAdmin, isMember, has, org };
}

/**
 * `viewer` is the viewer's organisation role or permission set (null for a
 * collaborator who is not a member); `grant` is their
 * `EventCollaborator.permissions` for this event. A grant never implies
 * another, and organisation-level operations need their organisation
 * permission whatever the grant.
 */
export function eventCapabilities(
  viewer: OrgViewer,
  grant: readonly EventPermission[] | null | undefined,
): EventCapabilities {
  const { isAdmin, isMember, has, org } = access(viewer, grant);
  const registrations = has(EventPermission.MANAGE_REGISTRATIONS);
  // JUDGE never satisfies `has` for any other permission (grants are exact).
  const judging = judgingPermissionsFor(isAdmin, isMember, grant ?? []);
  return {
    isAdmin,
    canManageRegistrations: registrations,
    // The CSV needs exports.attendees, or the real grant on this event.
    canExportAttendees: org("exports.attendees") || Boolean(grant?.includes(EventPermission.MANAGE_REGISTRATIONS)),
    canViewAnalytics: registrations,
    canManageInvitations: has(EventPermission.MANAGE_INVITATIONS),
    canCheckIn: has(EventPermission.CHECK_IN),
    canCheckInToLists: has(EventPermission.CHECK_IN),
    canManageCheckInLists: has(EventPermission.EDIT_DETAILS),
    canManageCheckInStation: isAdmin,
    canEditPageContent: has(EventPermission.EDIT_DETAILS),
    canEditEventDetails: isAdmin,
    canEditRegistrationForm: isAdmin,
    canManageSchedule: has(EventPermission.PUBLISH_AND_SCHEDULE),
    canPublish: org("events.publish"),
    canManageShortLink: isAdmin,
    canSendEmails: org("guests.email"),
    canManageFeedback: isAdmin,
    canViewFeedbackResponses: isAdmin,
    canDownloadReports: org("analytics.view"),
    canCompareEvents: org("analytics.view"),
    canSetEventRetention: isAdmin && org("guests.removeData"),
    canChangeEventAddress: isAdmin,
    // A clone is a new event, so it also needs events.create.
    canCloneEvent: isAdmin && org("events.create"),
    canEmbedEvent: isAdmin,
    canDeleteEvent: isAdmin,
    canManageCollaborators: org("events.collaborators"),
    canManageVolunteers: has(EventPermission.MANAGE_VOLUNTEERS),
    canJudge: judging.canJudge,
    canManageSponsors: has(EventPermission.MANAGE_SPONSORS),
    canManageSpeakers: has(EventPermission.MANAGE_SPEAKERS),
    canManageJudging: judging.canManageJudging,
    isJudgeOnly: judging.isJudgeOnly,
    canReviewProposals: has(EventPermission.REVIEW_PROPOSALS),
    isReviewerOnly: !isAdmin && !isMember && Boolean(grant?.includes(EventPermission.REVIEW_PROPOSALS)) && !hasNonJudgePermission(grant ?? []),
  };
}

/** The same rules for a recurring series, where `grant` is the series-level collaborator grant. */
export function seriesCapabilities(
  viewer: OrgViewer,
  grant: readonly EventPermission[] | null | undefined,
): SeriesCapabilities {
  const { isAdmin, has, org } = access(viewer, grant);
  return {
    isAdmin,
    canEditSeries: isAdmin,
    canManageInvitations: has(EventPermission.MANAGE_INVITATIONS),
    canManageSchedule: has(EventPermission.PUBLISH_AND_SCHEDULE),
    canManageRegistrations: has(EventPermission.MANAGE_REGISTRATIONS),
    canDownloadReports: org("analytics.view"),
  };
}
