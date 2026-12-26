import { EventPermission } from "@prisma/client";
import { judgingPermissionsFor } from "@/lib/judgingPermissions";
import { BUILT_IN_ROLE_PERMISSIONS, orgPermissionsCoverGrant, type OrgPermission } from "@/lib/permissionCatalogue";
import { eventPermissionSchema, type EventPermissionsDto } from "@/lib/mobile/schemas";

/*
 * Pure permission flags for the mobile organiser UI. The web derives its
 * controls from lib/eventDashboard/capabilities.ts; the one difference is
 * `manageRegistrations`, which this contract version keeps admin-only although
 * the shared RSVP cores also accept the MANAGE_REGISTRATIONS grant
 * (docs/PERMISSIONS.md#mobile-api).
 */

/**
 * `org` is the caller's organisation permission set (`orgPermissionsFor`,
 * custom roles included), or a boolean shorthand: true for the admin set,
 * false for none (a plain member or a collaborator who is not a member).
 */
export function eventPermissionsFor(org: boolean | ReadonlySet<OrgPermission>, grant: readonly EventPermission[], options: { submissionsEnabled?: boolean } = {}): EventPermissionsDto {
  const held: ReadonlySet<OrgPermission> = org === true ? BUILT_IN_ROLE_PERMISSIONS.ADMIN : org === false ? new Set<OrgPermission>() : org;
  const isAdmin = held.has("events.manage");
  const has = (permission: EventPermission) => orgPermissionsCoverGrant(held, permission) || grant.includes(permission);
  return {
    checkIn: has(EventPermission.CHECK_IN),
    // The same organisation permissions as the web: guests on every event
    // (events.manage, guests.manage), emails (guests.email), feedback
    // settings (events.manage) and the registration window (events.publish).
    manageRegistrations: orgPermissionsCoverGrant(held, EventPermission.MANAGE_REGISTRATIONS),
    sendEmails: held.has("guests.email"),
    schedule: has(EventPermission.PUBLISH_AND_SCHEDULE),
    manageFeedback: isAdmin,
    manageRegistrationWindow: held.has("events.publish"),
    // The judging workspace (resolveJudgeContext): events.manage or the JUDGE grant,
    // and only once the event takes submissions.
    judge: Boolean(options.submissionsEnabled) && judgingPermissionsFor(isAdmin, false, grant).canJudge,
  };
}

/** Guests and counts are visible to registration managers and to the check-in desk (which already sees the roster). */
export function canSeeGuests(permissions: EventPermissionsDto) {
  return permissions.manageRegistrations || permissions.checkIn;
}

type MobileEventPermission = (typeof eventPermissionSchema.options)[number];
const MOBILE_EVENT_PERMISSIONS: ReadonlySet<string> = new Set(eventPermissionSchema.options);

/**
 * Grants the mobile contract knows. JUDGE (docs/HACKATHON.md),
 * MANAGE_VOLUNTEERS (docs/VOLUNTEER_SHIFTS.md), MANAGE_SPONSORS
 * (docs/SPONSOR_PORTAL.md), REVIEW_PROPOSALS (docs/SPEAKER_CALL.md) and
 * MANAGE_SPEAKERS (docs/SPEAKER_PORTAL.md) are web-only: the DTOs leave them out, and a grant
 * made only of them opens no organiser route.
 */
export function isMobileEventPermission(permission: EventPermission): permission is EventPermission & MobileEventPermission {
  return MOBILE_EVENT_PERMISSIONS.has(permission);
}

/** Whether a grant carries anything the mobile organiser routes act on. */
export function hasMobileOrganiserPermission(grant: readonly EventPermission[]): boolean {
  return grant.some(isMobileEventPermission);
}
