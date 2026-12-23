import { EventEntryMode, EventStatus, Prisma, RegistrationMode, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { enqueueRsvpConfirmation, enqueueRsvpStatusNotification } from "@/lib/outbox";
import { countConfirmedForCapacity, countConfirmedUnits, takesCapacity } from "@/lib/teamUnits";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { holdsWalkInPlaces, onlineShareFullTx } from "@/lib/eventPlaces";

type LockedPlacesRow = { capacity: number | null; entryMode?: EventEntryMode | null; eventGroupId?: string | null; walkInPlaces?: number | null };

/** The place rule fields of a locked Event row (older test doubles may omit the walk-in columns). */
function placesEvent(id: string, row: LockedPlacesRow) {
  return { id, capacity: row.capacity, entryMode: row.entryMode ?? EventEntryMode.REGISTRATION_ONLY, eventGroupId: row.eventGroupId ?? null, walkInPlaces: row.walkInPlaces ?? null };
}

export { countConfirmedUnits };

/**
 * Confirmed count shown against `Event.capacity`. Pass the event's
 * `registrationMode` so TEAM events count registration units (teams plus solo
 * registrants); INDIVIDUAL events count confirmed RSVPs as before.
 */
export async function countConfirmedForEvent(eventId: string, registrationMode?: RegistrationMode): Promise<number> {
  return countConfirmedForCapacity(prisma, eventId, registrationMode);
}

export async function countConfirmedForInstance(
  eventInstanceId: string,
): Promise<number> {
  return prisma.rSVP.count({
    where: { eventInstanceId, status: RsvpStatus.CONFIRMED },
  });
}

/** Caller must already be inside the restore transaction. Uses the same target
 * row lock as new reservations so an undo cannot race a final-slot claim.
 * A restored online registration (not `walkIn`) also respects the places held
 * for walk-ins in "registration and walk-in" events (lib/eventPlaces.ts). */
export async function hasCapacityToRestoreConfirmedRsvp(
  tx: Prisma.TransactionClient,
  target: { eventId: string } | { eventInstanceId: string },
  /** `places`: how many confirmed registrations come back together (a family); 1 by default. */
  options: { walkIn?: boolean; places?: number } = {},
): Promise<boolean> {
  const places = Math.max(1, options.places ?? 1);
  let capacity: number | null;
  if ("eventId" in target) {
    const rows = await tx.$queryRaw<Array<LockedPlacesRow & { registrationMode?: RegistrationMode }>>`
      SELECT "capacity", "registrationMode", "entryMode", "eventGroupId", "walkInPlaces" FROM "Event" WHERE "id" = ${target.eventId} FOR UPDATE
    `;
    const event = rows[0];
    if (!event) return false;
    capacity = event.capacity;
    // TEAM events count registration units; a restored solo RSVP is one unit.
    if (event.registrationMode === RegistrationMode.TEAM) {
      return capacity == null || (await countConfirmedUnits(tx, target.eventId)) < capacity;
    }
    if (capacity == null) return true;
    const confirmed = await tx.rSVP.count({ where: { ...target, status: RsvpStatus.CONFIRMED, ...takesCapacity } });
    if (confirmed + places > capacity) return false;
    return options.walkIn || !(await onlineShareFullTx(tx, placesEvent(target.eventId, event), confirmed + places - 1));
  } else {
    await tx.$queryRaw`SELECT "id" FROM "EventInstance" WHERE "id" = ${target.eventInstanceId} FOR UPDATE`;
    const instance = await tx.eventInstance.findUnique({
      where: { id: target.eventInstanceId },
      select: { series: { select: { capacity: true } } },
    });
    if (!instance) return false;
    capacity = instance.series.capacity;
  }
  if (capacity == null) return true;
  const confirmed = await tx.rSVP.count({ where: { ...target, status: RsvpStatus.CONFIRMED, ...takesCapacity } });
  return confirmed + places <= capacity;
}

class FamilyChanged extends Error {}

/** Atomically promote/approve an RSVP (with its family) without exceeding the configured capacity. */
export async function confirmRsvpWithinCapacity(params: {
  rsvpId: string;
  eventId?: string;
  eventInstanceId?: string;
  expectedStatuses: RsvpStatus[];
  /** Approval requests must not be confirmed after their event has ended or been unpublished. */
  requireOpen?: boolean;
  /** One email for the whole family: `children` are the other members' ticket tokens. */
  notification?: { to: string; eventTitle: string; checkInToken: string; children?: string[] };
  /**
   * The rest of the family moving with `rsvpId` (lib/familyUnits.ts): all of
   * them are confirmed (or waitlisted) together, only when every one fits,
   * or nothing changes.
   */
  companionIds?: string[];
  /**
   * What to do when there is no room. By default the RSVP is left unchanged
   * and "full" is returned. "waitlist" instead moves it to WAITLISTED in the
   * same locked transaction and queues the waitlist email, so an organiser can
   * later promote it like any other waitlisted guest.
   */
  whenFull?: "reject" | "waitlist";
  /** Why, for the status history (lib/rsvpStatusHistory.ts); unnamed changes are recorded as 'unknown'. */
  historyReason?: "approve" | "promote" | "reaccept";
}): Promise<"confirmed" | "waitlisted" | "full" | "changed" | "closed"> {
  const target = params.eventId ? { eventId: params.eventId } : { eventInstanceId: params.eventInstanceId! };
  const ids = [params.rsvpId, ...(params.companionIds ?? [])];
  const outcome = await prisma.$transaction(async (tx): Promise<"confirmed" | "waitlisted" | "full" | "changed" | "closed"> => {
    if (params.historyReason) await setRsvpChangeReason(tx, params.historyReason);
    let capacity: number | null;
    let isOpen: boolean;
    let teamMode = false;
    let lockedEvent: ReturnType<typeof placesEvent> | null = null;
    if (params.eventId) {
      const events = await tx.$queryRaw<Array<LockedPlacesRow & { status: EventStatus; endDateTime: Date; registrationMode?: RegistrationMode }>>`
        SELECT "capacity", "status", "endDateTime", "registrationMode", "entryMode", "eventGroupId", "walkInPlaces" FROM "Event" WHERE "id" = ${params.eventId} FOR UPDATE
      `;
      const event = events[0];
      if (!event) return "changed";
      lockedEvent = placesEvent(params.eventId, event);
      capacity = event.capacity;
      isOpen = event.status === EventStatus.PUBLISHED && event.endDateTime > new Date();
      teamMode = event.registrationMode === RegistrationMode.TEAM;
    } else {
      const instances = await tx.$queryRaw<Array<{ capacity: number | null; status: EventStatus; endDateTime: Date }>>`
        SELECT s."capacity", s."status", i."endDateTime"
        FROM "EventSeries" s
        INNER JOIN "EventInstance" i ON i."eventSeriesId" = s."id"
        WHERE i."id" = ${params.eventInstanceId}
        FOR UPDATE OF s, i
      `;
      const instance = instances[0];
      if (!instance) return "changed";
      capacity = instance.capacity;
      isOpen = instance.status === EventStatus.PUBLISHED && instance.endDateTime > new Date();
    }
    if (params.requireOpen && !isOpen) return "closed";
    // TEAM events count units, and only solo RSVPs are confirmed one by one:
    // team members change status with their whole team (lib/core/teams.ts).
    const confirmed = teamMode
      ? await countConfirmedUnits(tx, params.eventId!)
      : await tx.rSVP.count({ where: { ...target, status: RsvpStatus.CONFIRMED, ...takesCapacity } });
    // A family needs a place for everyone in it.
    let full = capacity != null && confirmed + ids.length > capacity;
    if (!full && !teamMode && lockedEvent && holdsWalkInPlaces(lockedEvent)) {
      // An online registration (not a walk-in) also respects the places held
      // for walk-ins in "registration and walk-in" events (lib/eventPlaces.ts).
      const rsvp = await tx.rSVP.findUnique({ where: { id: params.rsvpId }, select: { isWalkIn: true } });
      if (rsvp && !rsvp.isWalkIn) full = await onlineShareFullTx(tx, lockedEvent, confirmed + ids.length - 1);
    }
    const moveAll = async (status: RsvpStatus) => {
      const moved = await tx.rSVP.updateMany({
        where: { id: { in: ids }, ...target, status: { in: params.expectedStatuses }, ...(teamMode ? { teamId: null } : {}) },
        data: { status },
      });
      // Someone in the family changed meanwhile: nothing moves.
      if (moved.count !== ids.length) throw new FamilyChanged();
    };
    if (full) {
      if (params.whenFull !== "waitlist") return "full";
      await moveAll(RsvpStatus.WAITLISTED);
      if (params.notification) await enqueueRsvpConfirmation(tx, { ...params.notification, status: RsvpStatus.WAITLISTED });
      return "waitlisted";
    }
    await moveAll(RsvpStatus.CONFIRMED);
    if (params.notification) {
      await enqueueRsvpStatusNotification(tx, {
        ...params.notification,
        approved: true,
      });
    }
    return "confirmed";
  }).catch((error: unknown) => {
    if (error instanceof FamilyChanged) return "changed" as const;
    throw error;
  });
  if (outcome === "confirmed" || outcome === "waitlisted") {
    for (const id of ids) {
      emitWebhookEvent({
        type: "registration.status_changed",
        rsvpId: id,
        status: outcome === "confirmed" ? RsvpStatus.CONFIRMED : RsvpStatus.WAITLISTED,
        previousStatus: params.expectedStatuses.length === 1 ? params.expectedStatuses[0]! : null,
      });
    }
  }
  return outcome;
}
