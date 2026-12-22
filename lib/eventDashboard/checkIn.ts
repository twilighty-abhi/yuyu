import "server-only";

import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadRsvpStatusCounts } from "@/lib/eventDashboard/data";
import { isStationExpired, stationAutoOffAt } from "@/lib/checkInStation";

/*
 * Data for the Check-in tab. Callers must already have checked
 * `ctx.permissions.canCheckIn`. Only booleans and counts leave this module:
 * the station PIN, its hash and its encrypted copy never do.
 */

export type CheckInDesk = {
  confirmed: number;
  checkedIn: number;
  /** The venue station works: a PIN is set and it has not turned itself off (boolean only). */
  stationEnabled: boolean;
  /** A venue station PIN is set, whether or not the station has turned itself off. */
  stationPinSet: boolean;
  /** The event ended more than 7 days ago, so the station is off and can't be turned on (lib/checkInStation.ts). */
  stationExpired: boolean;
  /** When the station turns itself off: 7 days after the event ends. */
  stationAutoOffAt: Date;
  /** Station PIN actions are organisation-admin operations (app/actions/checkin-station.ts). */
  canManageStation: boolean;
  /** Mirrors /api/exports/events/[eventId]/attendees: org admins or the MANAGE_REGISTRATIONS grant. */
  canExportAttendance: boolean;
  /** The public station path for this event; the PIN is what protects it. */
  stationUrl: string;
};

export async function loadCheckInDesk(ctx: EventDashboardContext): Promise<CheckInDesk> {
  const { event, permissions, organisation, origin } = ctx;
  const counts = await loadRsvpStatusCounts(event.id);
  const stationExpired = isStationExpired(event, ctx.now);
  return {
    confirmed: counts.confirmed,
    checkedIn: counts.checkedIn,
    stationEnabled: Boolean(event.checkInStationPinHash) && !stationExpired,
    stationPinSet: Boolean(event.checkInStationPinHash),
    stationExpired,
    stationAutoOffAt: stationAutoOffAt(event),
    canManageStation: permissions.canManageCheckInStation,
    canExportAttendance: permissions.canExportAttendees,
    stationUrl: `${origin}/${organisation.slug}/${event.slug}/check-in`,
  };
}
