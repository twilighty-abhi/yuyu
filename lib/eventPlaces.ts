import "server-only";

import { EventPrivacyType, Prisma, RsvpStatus } from "@prisma/client";
import { enqueueRsvpStatusNotification } from "@/lib/outbox";
import { takesCapacity } from "@/lib/teamUnits";
import { effectiveEntryMode, onlineRegistrationFull, type PlacesEvent } from "@/lib/walkInRules";

/**
 * Place counting and waitlist promotion for individual registrations
 * (docs/EVENT_GROUPS.md, "Walk-in entry", "Places"). Every function here runs
 * inside a caller's transaction that already holds the Event row (or the
 * EventInstance row) `FOR UPDATE`, so the counts cannot race a booking, a
 * walk-in or another promotion.
 */

/** Confirmed places taken (crew excluded), and those not taken by walk-ins. */
export async function countEventPlacesTx(tx: Prisma.TransactionClient, eventId: string): Promise<{ confirmed: number; confirmedOnline: number }> {
  const [confirmed, confirmedWalkIns] = await Promise.all([
    tx.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED, ...takesCapacity } }),
    tx.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED, isWalkIn: true, ...takesCapacity } }),
  ]);
  return { confirmed, confirmedOnline: confirmed - confirmedWalkIns };
}

export const onlinePlacesEventSelect = { capacity: true, entryMode: true, eventGroupId: true, walkInPlaces: true } satisfies Prisma.EventSelect;

/**
 * Whether one more online (not walk-in) registration may be confirmed: the
 * event has a free place and, for "registration and walk-in" events, the
 * online share (`capacity - walkInPlaces`) has room. Automatic promotion
 * uses this; staff confirmations of online registrations (promote, approve,
 * re-accept, Undo restore) apply the same rule through `onlineShareFullTx`.
 * Door admissions use any free place.
 */
export async function hasOnlinePlaceTx(
  tx: Prisma.TransactionClient,
  event: Prisma.EventGetPayload<{ select: typeof onlinePlacesEventSelect }> & { id: string },
): Promise<boolean> {
  if (event.capacity == null) return true;
  return !onlineRegistrationFull(event, await countEventPlacesTx(tx, event.id));
}

/** Whether a "registration and walk-in" event holds places for the door (so online registration has its own, smaller limit). */
export function holdsWalkInPlaces(event: PlacesEvent): boolean {
  return effectiveEntryMode(event) === "BOTH" && event.walkInPlaces != null && event.capacity != null;
}

/**
 * For a caller that has already counted `confirmed` places under the lock:
 * whether the online share is used up. False (and no query) unless the event
 * holds places for walk-ins.
 */
export async function onlineShareFullTx(tx: Prisma.TransactionClient, event: PlacesEvent & { id: string }, confirmed: number): Promise<boolean> {
  if (!holdsWalkInPlaces(event)) return false;
  const walkIns = await tx.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED, isWalkIn: true, ...takesCapacity } });
  return onlineRegistrationFull(event, { confirmed, confirmedOnline: confirmed - walkIns });
}

/**
 * After a confirmed place was freed (a cancellation, or an undone walk-in),
 * confirm the oldest waitlisted registration, but only when there is really
 * room for it: a capacity override at the door can leave an event over
 * capacity, and in "registration and walk-in" events the online share may be
 * used up while held places are free. Approval-required events never promote
 * automatically. Queues the approval email; returns the promoted id so the
 * caller can raise its webhook after commit.
 */
export async function promoteOldestWaitlistedTx(
  tx: Prisma.TransactionClient,
  target: { eventId: string } | { eventInstanceId: string },
  eventTitle: string,
): Promise<string | null> {
  if ("eventId" in target) {
    const event = await tx.event.findUnique({ where: { id: target.eventId }, select: { id: true, privacyType: true, ...onlinePlacesEventSelect } });
    if (!event || event.privacyType === EventPrivacyType.APPROVAL_REQUIRED) return null;
    if (!(await hasOnlinePlaceTx(tx, event))) return null;
  } else {
    const instance = await tx.eventInstance.findUnique({ where: { id: target.eventInstanceId }, select: { series: { select: { capacity: true, privacyType: true } } } });
    if (!instance || instance.series.privacyType === EventPrivacyType.APPROVAL_REQUIRED) return null;
    const capacity = instance.series.capacity;
    if (capacity != null && (await tx.rSVP.count({ where: { ...target, status: RsvpStatus.CONFIRMED, ...takesCapacity } })) >= capacity) return null;
  }
  const next = await tx.rSVP.findFirst({
    where: { ...target, status: RsvpStatus.WAITLISTED },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, checkInToken: true, guestEmail: true, user: { select: { email: true } } },
  });
  if (!next) return null;
  const promoted = await tx.rSVP.updateMany({ where: { id: next.id, status: RsvpStatus.WAITLISTED }, data: { status: RsvpStatus.CONFIRMED } });
  if (promoted.count !== 1) return null;
  const to = next.user?.email?.trim() || next.guestEmail;
  if (to) await enqueueRsvpStatusNotification(tx, { to, eventTitle, approved: true, checkInToken: next.checkInToken });
  return next.id;
}

/** Whether an undone walk-in should move the waitlist: not for walk-in only events, where the place is for the door. */
export function undoneWalkInMovesWaitlist(event: { eventGroupId: string | null; entryMode: Parameters<typeof effectiveEntryMode>[0]["entryMode"] }): boolean {
  return effectiveEntryMode(event) !== "WALK_IN";
}
