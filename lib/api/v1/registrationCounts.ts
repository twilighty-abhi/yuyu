import "server-only";

import { RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { registrationCountsResponseSchema } from "@/lib/api/v1/schemas";

/*
 * Registration counts for an event (registrations:read; docs/MCP.md,
 * get_registration_counts). Grouped counts only: no row, name or id of a
 * registration is read. Capacity is the organiser's number, not places
 * left: teams, crew and event-group passes count against it differently,
 * and the dashboard remains the authority on availability.
 */

/** null when the event is not this organisation's. */
export async function getApiRegistrationCounts(organisationId: string, eventId: string) {
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId }, select: { id: true, capacity: true } });
  if (!event) return null;
  const [byStatus, crew, checkedIn] = await Promise.all([
    prisma.rSVP.groupBy({ by: ["status"], where: { eventId: event.id }, _count: { _all: true } }),
    prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED, isCrew: true } }),
    prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED, checkedInAt: { not: null } } }),
  ]);
  const count = (status: RsvpStatus) => byStatus.find((row) => row.status === status)?._count._all ?? 0;
  return registrationCountsResponseSchema.parse({
    data: {
      capacity: event.capacity,
      confirmed: count(RsvpStatus.CONFIRMED),
      waitlisted: count(RsvpStatus.WAITLISTED),
      pendingApproval: count(RsvpStatus.PENDING_APPROVAL),
      rejected: count(RsvpStatus.REJECTED),
      crew,
      checkedIn,
    },
  });
}
