import { EventPermission, MembershipRole } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  buildAttendeeScope,
  checkInRsvpWhere,
  hasCheckInScope,
  hasEventRegistrationScope,
  hasRegistrationScope,
  registrationEventWhere,
  registrationRsvpWhere,
  seesEventCheckIns,
  seesEventRegistrations,
  seesFeedbackAuthors,
  seesSeriesRegistrations,
} from "@/lib/dashboardAttendeeScope";
import { eventCapabilities, seriesCapabilities } from "@/lib/eventDashboard/capabilities";

/*
 * The dashboard home and the organisation overview show attendee data under
 * the event dashboard rule (docs/PERMISSIONS.md, "Dashboard home and
 * organisation overview"). A plain MEMBER without a grant gets none of it.
 */

const ORG = "org_1";
const EVENT = { id: "event_1", organisationId: ORG };
const SERIES = { id: "series_1", organisationId: ORG };
const ALL = Object.values(EventPermission);

function scopeFor(role: MembershipRole | null, eventGrant: EventPermission[] | null, seriesGrant: EventPermission[] | null = null) {
  return buildAttendeeScope(role ? [{ role, organisationId: ORG }] : [], [
    ...(eventGrant ? [{ eventId: EVENT.id, eventSeriesId: null, permissions: eventGrant }] : []),
    ...(seriesGrant ? [{ eventId: null, eventSeriesId: SERIES.id, permissions: seriesGrant }] : []),
  ]);
}

describe("attendee data on the dashboard home and organisation overview", () => {
  it("gives a plain member nothing", () => {
    const scope = scopeFor(MembershipRole.MEMBER, null);
    expect(scope).toEqual({ adminOrgIds: [], guestOrgIds: [], registrationEventIds: [], registrationSeriesIds: [], checkInEventIds: [] });
    expect(seesEventRegistrations(scope, EVENT)).toBe(false);
    expect(seesSeriesRegistrations(scope, SERIES)).toBe(false);
    expect(seesEventCheckIns(scope, EVENT)).toBe(false);
    expect(seesFeedbackAuthors(scope, ORG)).toBe(false);
    expect(hasRegistrationScope(scope)).toBe(false);
    expect(hasEventRegistrationScope(scope)).toBe(false);
    expect(hasCheckInScope(scope)).toBe(false);
  });

  it.each([MembershipRole.OWNER, MembershipRole.ADMIN])("gives %s everything in their organisation and nothing in another", (role) => {
    const scope = scopeFor(role, null);
    expect(seesEventRegistrations(scope, EVENT)).toBe(true);
    expect(seesSeriesRegistrations(scope, SERIES)).toBe(true);
    expect(seesEventCheckIns(scope, EVENT)).toBe(true);
    expect(seesFeedbackAuthors(scope, ORG)).toBe(true);
    const foreign = { id: EVENT.id, organisationId: "org_2" };
    expect(seesEventRegistrations(scope, foreign)).toBe(false);
    expect(seesEventCheckIns(scope, foreign)).toBe(false);
    expect(seesFeedbackAuthors(scope, "org_2")).toBe(false);
  });

  it.each(ALL.map((permission) => [permission]))("matches the event dashboard for a member holding only %s on the event", (permission) => {
    const scope = scopeFor(MembershipRole.MEMBER, [permission]);
    const can = eventCapabilities(MembershipRole.MEMBER, [permission]);
    expect(seesEventRegistrations(scope, EVENT)).toBe(can.canManageRegistrations);
    expect(seesEventRegistrations(scope, EVENT)).toBe(permission === EventPermission.MANAGE_REGISTRATIONS);
    expect(seesEventCheckIns(scope, EVENT)).toBe(can.canManageRegistrations || can.canCheckIn);
    expect(seesEventCheckIns(scope, EVENT)).toBe(permission === EventPermission.MANAGE_REGISTRATIONS || permission === EventPermission.CHECK_IN);
    // Feedback authors stay with owners and admins whatever the grant.
    expect(seesFeedbackAuthors(scope, ORG)).toBe(can.canViewFeedbackResponses);
    expect(seesFeedbackAuthors(scope, ORG)).toBe(false);
    // A grant on one event never reaches another event or a series.
    expect(seesEventRegistrations(scope, { id: "event_2", organisationId: ORG })).toBe(false);
    expect(seesEventCheckIns(scope, { id: "event_2", organisationId: ORG })).toBe(false);
    expect(seesSeriesRegistrations(scope, SERIES)).toBe(false);
  });

  it.each(ALL.map((permission) => [permission]))("matches the series page for a member holding only %s on the series", (permission) => {
    const scope = scopeFor(MembershipRole.MEMBER, null, [permission]);
    expect(seesSeriesRegistrations(scope, SERIES)).toBe(seriesCapabilities(MembershipRole.MEMBER, [permission]).canManageRegistrations);
    expect(seesSeriesRegistrations(scope, SERIES)).toBe(permission === EventPermission.MANAGE_REGISTRATIONS);
    // A series grant never reaches a standalone event.
    expect(seesEventRegistrations(scope, EVENT)).toBe(false);
    expect(seesEventCheckIns(scope, EVENT)).toBe(false);
  });

  it("says which stat cards have something to count", () => {
    const checkInOnly = scopeFor(MembershipRole.MEMBER, [EventPermission.CHECK_IN]);
    expect(hasRegistrationScope(checkInOnly)).toBe(false);
    expect(hasCheckInScope(checkInOnly)).toBe(true);
    const seriesOnly = scopeFor(MembershipRole.MEMBER, null, [EventPermission.MANAGE_REGISTRATIONS]);
    expect(hasRegistrationScope(seriesOnly)).toBe(true);
    expect(hasEventRegistrationScope(seriesOnly)).toBe(false);
    expect(hasCheckInScope(seriesOnly)).toBe(true);
    expect(hasEventRegistrationScope(scopeFor(MembershipRole.MEMBER, [EventPermission.MANAGE_REGISTRATIONS]))).toBe(true);
  });

  it("builds queries that match nothing for a plain member and only the granted targets otherwise", () => {
    const nothing = scopeFor(MembershipRole.MEMBER, [EventPermission.EDIT_DETAILS, EventPermission.MANAGE_INVITATIONS, EventPermission.PUBLISH_AND_SCHEDULE, EventPermission.JUDGE]);
    expect(registrationEventWhere(nothing)).toEqual({ OR: [{ organisationId: { in: [] } }, { id: { in: [] } }] });
    expect(registrationRsvpWhere(nothing)).toEqual({
      OR: [
        { event: { organisationId: { in: [] } } },
        { eventInstance: { series: { organisationId: { in: [] } } } },
        { eventId: { in: [] } },
        { eventInstance: { eventSeriesId: { in: [] } } },
      ],
    });
    expect(checkInRsvpWhere(nothing).OR).toContainEqual({ eventId: { in: [] } });

    const granted = scopeFor(MembershipRole.MEMBER, [EventPermission.CHECK_IN], [EventPermission.MANAGE_REGISTRATIONS]);
    expect(registrationRsvpWhere(granted).OR).toEqual([
      { event: { organisationId: { in: [] } } },
      { eventInstance: { series: { organisationId: { in: [] } } } },
      { eventId: { in: [] } },
      { eventInstance: { eventSeriesId: { in: [SERIES.id] } } },
    ]);
    expect(checkInRsvpWhere(granted).OR).toHaveLength(5);
    expect(checkInRsvpWhere(granted).OR).toContainEqual({ eventId: { in: [EVENT.id] } });

    const admin = scopeFor(MembershipRole.ADMIN, null);
    expect(registrationEventWhere(admin)).toEqual({ OR: [{ organisationId: { in: [ORG] } }, { id: { in: [] } }] });
  });
});
