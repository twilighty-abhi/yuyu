import type { Prisma } from "@prisma/client";

/*
 * Which registrations the capacity and guest-flow rules apply to. Kept in a
 * module without imports so every RSVP helper can use it without import
 * cycles (lib/teamUnits.ts re-exports it).
 */

/**
 * Spread into every RSVP count compared with a capacity: crew tickets
 * (docs/CREW.md), sponsor staff passes (docs/SPONSOR_PORTAL.md) and speaker
 * tickets (docs/SPEAKER_PORTAL.md) count in headcounts but never take an
 * attendee place.
 */
export const takesCapacity = { isCrew: false, sponsorId: null, speakerId: null } as const satisfies Prisma.RSVPWhereInput;

/**
 * Spread into lookups of the registrations the guest flows act on (teams,
 * judging entrants, attendance questions, waitlists, event-group checks):
 * never a crew ticket, a sponsor staff pass or a speaker ticket, which
 * organisers manage in Guests → Crew, Event page → Sponsors and Event page →
 * Speakers.
 */
export const guestRegistration = takesCapacity;

/** A crew ticket, a sponsor staff pass or a speaker ticket: issued by the organisers' side, never cancelled or edited through the guest flows. */
export function isIssuedTicket(rsvp: { isCrew?: boolean | null; sponsorId?: string | null; speakerId?: string | null }): boolean {
  return rsvp.isCrew === true || (typeof rsvp.sponsorId === "string" && rsvp.sponsorId.length > 0) || (typeof rsvp.speakerId === "string" && rsvp.speakerId.length > 0);
}
