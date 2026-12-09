import type { EventPermission, MembershipRole, Prisma } from "@prisma/client";
import { eventCapabilities, seriesCapabilities } from "@/lib/eventDashboard/capabilities";

/*
 * Which attendee data the dashboard home (lib/dashboardHome.ts) and the
 * organisation overview (lib/orgDashboard.ts) may show one viewer. Those
 * pages list every event of the organisations the viewer belongs to, but
 * attendee data follows the event dashboard rule (docs/PERMISSIONS.md):
 *
 * - registration numbers, sign-up activity and attendee names need
 *   organisation OWNER/ADMIN or `MANAGE_REGISTRATIONS` on that event or series
 *   (`canManageRegistrations`, the guest list rule);
 * - check-in counts and the names at the door are also shown to the check-in
 *   desk (`canCheckIn`), which already works with the roster;
 * - who sent feedback is for OWNER/ADMIN only (`canViewFeedbackResponses`).
 *
 * A plain MEMBER without a grant gets none of it. The flags come from
 * `eventCapabilities` / `seriesCapabilities`, so these pages cannot drift
 * from the event dashboard. Pure, so the rule is unit tested.
 */

export type AttendeeScope = {
  /** Organisations where the viewer is OWNER/ADMIN: all attendee data of every event and series. */
  adminOrgIds: string[];
  /** Standalone events whose registration data a collaborator grant opens. */
  registrationEventIds: string[];
  /** Series whose registration data a series grant opens. */
  registrationSeriesIds: string[];
  /** Standalone events whose check-in desk a collaborator grant opens. */
  checkInEventIds: string[];
};

export type ScopeMembership = { role: MembershipRole; organisationId: string };
export type ScopeGrant = { eventId: string | null; eventSeriesId: string | null; permissions: readonly EventPermission[] };

export function buildAttendeeScope(memberships: readonly ScopeMembership[], grants: readonly ScopeGrant[]): AttendeeScope {
  const scope: AttendeeScope = { adminOrgIds: [], registrationEventIds: [], registrationSeriesIds: [], checkInEventIds: [] };
  for (const membership of memberships) {
    if (eventCapabilities(membership.role, null).isAdmin) scope.adminOrgIds.push(membership.organisationId);
  }
  for (const grant of grants) {
    if (grant.eventId) {
      // The role is left out on purpose: only what the grant itself opens is recorded here.
      const can = eventCapabilities(null, grant.permissions);
      if (can.canManageRegistrations) scope.registrationEventIds.push(grant.eventId);
      if (can.canCheckIn) scope.checkInEventIds.push(grant.eventId);
    } else if (grant.eventSeriesId && seriesCapabilities(null, grant.permissions).canManageRegistrations) {
      scope.registrationSeriesIds.push(grant.eventSeriesId);
    }
  }
  return scope;
}

type EventRef = { id: string; organisationId: string };

/** Registration numbers, sign-ups and attendee names of a standalone event. */
export function seesEventRegistrations(scope: AttendeeScope, event: EventRef): boolean {
  return scope.adminOrgIds.includes(event.organisationId) || scope.registrationEventIds.includes(event.id);
}

/** Registration numbers of a series and its dates. */
export function seesSeriesRegistrations(scope: AttendeeScope, series: EventRef): boolean {
  return scope.adminOrgIds.includes(series.organisationId) || scope.registrationSeriesIds.includes(series.id);
}

/** Check-in counts and the names at the door of a standalone event. */
export function seesEventCheckIns(scope: AttendeeScope, event: EventRef): boolean {
  return seesEventRegistrations(scope, event) || scope.checkInEventIds.includes(event.id);
}

/** Who sent feedback: organisation OWNER/ADMIN only. */
export function seesFeedbackAuthors(scope: AttendeeScope, organisationId: string): boolean {
  return scope.adminOrgIds.includes(organisationId);
}

/** True when the viewer may see registration data of at least one event or series. */
export function hasRegistrationScope(scope: AttendeeScope): boolean {
  return scope.adminOrgIds.length > 0 || scope.registrationEventIds.length > 0 || scope.registrationSeriesIds.length > 0;
}

/** True when the viewer may see registration data of at least one standalone event (feedback counts live there). */
export function hasEventRegistrationScope(scope: AttendeeScope): boolean {
  return scope.adminOrgIds.length > 0 || scope.registrationEventIds.length > 0;
}

/** True when the viewer may see check-in data of at least one event or series. */
export function hasCheckInScope(scope: AttendeeScope): boolean {
  return hasRegistrationScope(scope) || scope.checkInEventIds.length > 0;
}

/** Standalone events whose registration data (and feedback counts) the viewer may see. */
export function registrationEventWhere(scope: AttendeeScope): Prisma.EventWhereInput {
  return { OR: [{ organisationId: { in: scope.adminOrgIds } }, { id: { in: scope.registrationEventIds } }] };
}

function registrationRsvpBranches(scope: AttendeeScope): Prisma.RSVPWhereInput[] {
  return [
    { event: { organisationId: { in: scope.adminOrgIds } } },
    { eventInstance: { series: { organisationId: { in: scope.adminOrgIds } } } },
    { eventId: { in: scope.registrationEventIds } },
    { eventInstance: { eventSeriesId: { in: scope.registrationSeriesIds } } },
  ];
}

/** Registrations whose existence, status and attendee name the viewer may see. */
export function registrationRsvpWhere(scope: AttendeeScope): Prisma.RSVPWhereInput {
  return { OR: registrationRsvpBranches(scope) };
}

/** Registrations whose check-in the viewer may see: the above plus the events where they staff the check-in desk. */
export function checkInRsvpWhere(scope: AttendeeScope): Prisma.RSVPWhereInput {
  return { OR: [...registrationRsvpBranches(scope), { eventId: { in: scope.checkInEventIds } }] };
}
