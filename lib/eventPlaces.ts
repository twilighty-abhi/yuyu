import "server-only";

import { EventPrivacyType, Prisma, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { enqueueRsvpStatusNotification } from "@/lib/outbox";
import { takesCapacity } from "@/lib/teamUnits";
import { effectiveEntryMode, onlinePlacesLeft, onlineRegistrationFull, type PlacesEvent } from "@/lib/walkInRules";
import { memberEmail, memberName, waitingFamiliesTx, type FamilyMember } from "@/lib/familyUnits";
import { withRsvpChangeReason } from "@/lib/rsvpStatusHistory";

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
 * After confirmed places were freed (a cancellation, or an undone walk-in),
 * confirm waitlisted registrations in waitlist order, but only when there is
 * really room: a capacity override at the door can leave an event over
 * capacity, and in "registration and walk-in" events the online share may be
 * used up while held places are free. Approval-required events never promote
 * automatically.
 *
 * A family (a parent and the children they registered, lib/familyUnits.ts)
 * moves as one unit and only when every member fits; a family that doesn't
 * fit is passed over for the next unit that does, so a freed place is never
 * left empty. Units are promoted until `freed` places are used (at least the
 * first unit that fits, when more places are free than were freed, so a
 * family waiting behind a raised capacity gets in as a whole). One status
 * email per family goes to the parent, listing the children. Returns the
 * promoted ids so the caller can raise their webhooks after commit.
 */
export async function promoteWaitlistedTx(
  tx: Prisma.TransactionClient,
  target: { eventId: string } | { eventInstanceId: string },
  eventTitle: string,
  freed = 1,
): Promise<string[]> {
  let left: number;
  if ("eventId" in target) {
    const event = await tx.event.findUnique({ where: { id: target.eventId }, select: { id: true, privacyType: true, ...onlinePlacesEventSelect } });
    if (!event || event.privacyType === EventPrivacyType.APPROVAL_REQUIRED) return [];
    if (event.capacity == null) left = Number.POSITIVE_INFINITY;
    else left = onlinePlacesLeft(event, await countEventPlacesTx(tx, event.id)) ?? Number.POSITIVE_INFINITY;
  } else {
    const instance = await tx.eventInstance.findUnique({ where: { id: target.eventInstanceId }, select: { series: { select: { capacity: true, privacyType: true } } } });
    if (!instance || instance.series.privacyType === EventPrivacyType.APPROVAL_REQUIRED) return [];
    const capacity = instance.series.capacity;
    left = capacity == null ? Number.POSITIVE_INFINITY : capacity - (await tx.rSVP.count({ where: { ...target, status: RsvpStatus.CONFIRMED, ...takesCapacity } }));
  }
  if (left <= 0 || freed <= 0) return [];
  const units = await waitingFamiliesTx(tx, target);
  if (units.length === 0) return [];
  // Recorded as 'auto-promote' in the status history; the caller's reason comes back afterwards.
  return withRsvpChangeReason(tx, "auto-promote", async () => {
    const promotedIds: string[] = [];
    for (const unit of units) {
      if (promotedIds.length >= freed) break;
      if (unit.length > left) continue;
      const ids = unit.map((member) => member.id);
      const promoted = await tx.rSVP.updateMany({ where: { id: { in: ids }, status: RsvpStatus.WAITLISTED }, data: { status: RsvpStatus.CONFIRMED } });
      if (promoted.count !== ids.length) throw new Error("Waitlist changed during promotion.");
      left -= unit.length;
      promotedIds.push(...ids);
      await notifyFamilyStatusTx(tx, unit, { eventTitle, approved: true });
    }
    return promotedIds;
  });
}

/**
 * One status email for a family (or a single registration): to the parent's
 * address, about the first member's ticket, listing the others. Approved
 * emails carry each ticket; declined ones name each person.
 */
export async function notifyFamilyStatusTx(
  tx: Prisma.TransactionClient,
  members: readonly FamilyMember[],
  params: { eventTitle: string; approved: boolean },
): Promise<void> {
  const [first, ...others] = members;
  if (!first) return;
  const to = memberEmail(first);
  if (!to) return;
  await enqueueRsvpStatusNotification(tx, {
    to,
    eventTitle: params.eventTitle,
    approved: params.approved,
    ...(params.approved ? { checkInToken: first.checkInToken } : { recipientName: first.guardianName?.trim() || memberName(first), checkInToken: first.checkInToken }),
    ...(others.length > 0 ? { children: others.map((member) => member.checkInToken) } : {}),
  });
}

/** Whether an undone walk-in should move the waitlist: not for walk-in only events, where the place is for the door. */
export function undoneWalkInMovesWaitlist(event: { eventGroupId: string | null; entryMode: Parameters<typeof effectiveEntryMode>[0]["entryMode"] }): boolean {
  return effectiveEntryMode(event) !== "WALK_IN";
}

/**
 * For public pages (outside a transaction): whether online registration is
 * full, given the confirmed places already counted. "Registration and
 * walk-in" events that hold places for the door also stop at their online
 * share (docs/FEATURES.md, "On-the-spot registration"). Advisory only:
 * registering decides again under the lock.
 */
export async function publicRegistrationFull(event: PlacesEvent & { id: string }, confirmed: number): Promise<boolean> {
  if (event.capacity == null) return false;
  if (confirmed >= event.capacity) return true;
  if (!holdsWalkInPlaces(event)) return false;
  const walkIns = await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED, isWalkIn: true, ...takesCapacity } });
  return onlineRegistrationFull(event, { confirmed, confirmedOnline: confirmed - walkIns });
}
