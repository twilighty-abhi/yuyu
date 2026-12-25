import "server-only";

import { cache } from "react";
import { loadShiftBoard, type ShiftBoard, type VolunteerContext } from "@/lib/core/crewShifts";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";

/*
 * Guests → Shifts data (docs/VOLUNTEER_SHIFTS.md). Callers must have checked
 * `ctx.permissions.canManageVolunteers` (the rule every shift action
 * re-checks on the server). Crew emails appear only in the assign list and
 * the hours report; ticket tokens never leave lib/core.
 */

function volunteerContext(ctx: EventDashboardContext): VolunteerContext {
  const { event } = ctx;
  return {
    userId: ctx.userId,
    organisationId: ctx.organisation.id,
    orgSlug: ctx.organisation.slug,
    eventId: event.id,
    eventSlug: event.slug,
    event: {
      title: event.title,
      timezone: event.timezone,
      status: event.status,
      startDateTime: event.startDateTime,
      endDateTime: event.endDateTime,
      crewShiftSignupEnabled: event.crewShiftSignupEnabled,
    },
  };
}

export const loadEventShiftBoard = cache(async (ctx: EventDashboardContext): Promise<ShiftBoard> => loadShiftBoard(volunteerContext(ctx), ctx.now));
