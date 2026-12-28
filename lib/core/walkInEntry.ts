import "server-only";

import { EventPermission, EventStatus, Prisma, RsvpStatus } from "@prisma/client";
import { CUSTOM_ROLE_GRANT_SELECT, orgPermissionsCoverGrant, orgPermissionsFor } from "@/lib/permissionCatalogue";
import { prisma } from "@/lib/db";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { recordAuditEvent } from "@/lib/audit";
import { isPassScanCodeShape } from "@/lib/passPaths";
import { takesCapacity } from "@/lib/teamUnits";
import { commitCheckInProjectionTx, type CheckInSource } from "@/lib/checkInMutations";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { allowsWalkIns, walkInRoom } from "@/lib/walkInRules";
import type { CheckInDayDate } from "@/lib/checkInDays";

/**
 * Walk-in entry for events in an event group (docs/EVENT_GROUPS.md,
 * "Walk-in entry"). A pass scanned at an event that allows walk-ins, with no
 * registration there, is registered (`RSVP.isWalkIn`) and checked in in one
 * transaction under the Event row lock, so two devices or a crowd at the
 * door can never admit more people than there are places. Live updates and
 * webhooks leave only after that transaction commits.
 *
 * The scanned code is a bearer secret: never log, audit or return it.
 */

/** The event fields every walk-in decision reads; re-read under the lock before writing. */
export const walkInEventSelect = {
  id: true,
  organisationId: true,
  eventGroupId: true,
  entryMode: true,
  capacity: true,
  status: true,
  stationCanAdmitWalkIns: true,
  stationCanOverrideCapacity: true,
} satisfies Prisma.EventSelect;

export type WalkInEvent = Prisma.EventGetPayload<{ select: typeof walkInEventSelect }>;

/**
 * Who is scanning. A signed-in desk user already passed the CHECK_IN grant
 * check and may add walk-ins while there is room; overriding a full event
 * (audited) also needs organisation OWNER/ADMIN or the event's
 * MANAGE_REGISTRATIONS grant. The PIN door station may add walk-ins only with
 * `stationCanAdmitWalkIns`, and override capacity only with
 * `stationCanOverrideCapacity` as well.
 */
export type WalkInActor = { kind: "desk"; userId: string } | { kind: "station" };

function actorCanAdmit(event: WalkInEvent, actor: WalkInActor): boolean {
  if (!allowsWalkIns(event)) return false;
  return actor.kind === "desk" || event.stationCanAdmitWalkIns;
}

/**
 * Registration managers only: an organisation permission covering
 * MANAGE_REGISTRATIONS (`events.manage`, `guests.manage`), or a collaborator
 * with MANAGE_REGISTRATIONS on this event (the rule `canManageRegistrationsFor`
 * applies). Read through the caller's client, so `admitWalkIn` decides under
 * the Event row lock and a grant removed mid-scan is honoured.
 */
export async function deskManagesRegistrations(client: Prisma.TransactionClient | typeof prisma, event: { id: string; organisationId: string }, userId: string): Promise<boolean> {
  const membership = await client.membership.findUnique({ where: { userId_organisationId: { userId, organisationId: event.organisationId } }, select: { role: true, organisationId: true, customRole: CUSTOM_ROLE_GRANT_SELECT } });
  if (membership && orgPermissionsCoverGrant(orgPermissionsFor(membership), EventPermission.MANAGE_REGISTRATIONS)) return true;
  const grant = await client.eventCollaborator.findFirst({ where: { userId, eventId: event.id, permissions: { has: EventPermission.MANAGE_REGISTRATIONS } }, select: { id: true } });
  return Boolean(grant);
}

async function actorCanOverride(client: Prisma.TransactionClient | typeof prisma, event: WalkInEvent, actor: WalkInActor): Promise<boolean> {
  if (!actorCanAdmit(event, actor)) return false;
  if (actor.kind === "station") return event.stationCanOverrideCapacity;
  return deskManagesRegistrations(client, event, actor.userId);
}

export type WalkInPreview = {
  /** The pass holder's name (the pass is this event group's). */
  name: string;
  /** "none": not registered here; "waitlisted": on this event's waitlist. */
  registration: "none" | "waitlisted";
  /** Confirmed places taken (crew excluded) and the capacity (null: unlimited). */
  placesTaken: number;
  capacity: number | null;
  full: boolean;
  /** Whether this desk user (a registration manager) or station may add them although the event is full. */
  canOverride: boolean;
};

/** This event group's pass for a scanned code, or null (unknown, or another group/organisation). */
async function findGroupPass(client: Prisma.TransactionClient | typeof prisma, event: WalkInEvent, code: string) {
  if (!event.eventGroupId || !isPassScanCodeShape(code)) return null;
  const pass = await client.pass.findUnique({
    where: { scanCode: code },
    select: { id: true, name: true, eventGroupId: true, booking: { select: { contactEmail: true } }, eventGroup: { select: { organisationId: true } } },
  });
  if (!pass || pass.eventGroupId !== event.eventGroupId || pass.eventGroup.organisationId !== event.organisationId) return null;
  return pass;
}

function countConfirmedPlaces(client: Prisma.TransactionClient | typeof prisma, eventId: string) {
  return client.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED, ...takesCapacity } });
}

/**
 * What a walk-in scan would do, for the confirm dialog. Null when the scan is
 * not a walk-in: walk-ins are off for this actor, the code is not this
 * group's pass, or the pass already has a registration other than a
 * waitlisted one (the normal check-in handles that). Advisory only:
 * `admitWalkIn` decides again under the lock.
 */
export async function previewWalkIn(event: WalkInEvent, code: string, actor: WalkInActor): Promise<WalkInPreview | null> {
  if (!actorCanAdmit(event, actor) || event.status !== EventStatus.PUBLISHED) return null;
  const pass = await findGroupPass(prisma, event, code);
  if (!pass) return null;
  const existing = await prisma.rSVP.findUnique({ where: { eventId_passId: { eventId: event.id, passId: pass.id } }, select: { status: true } });
  if (existing && existing.status !== RsvpStatus.WAITLISTED) return null;
  const placesTaken = await countConfirmedPlaces(prisma, event.id);
  return {
    name: pass.name,
    registration: existing ? "waitlisted" : "none",
    placesTaken,
    capacity: event.capacity,
    full: !walkInRoom(event, placesTaken),
    canOverride: await actorCanOverride(prisma, event, actor),
  };
}

export type WalkInAdmission =
  /** A new walk-in registration, checked in. */
  | { state: "added"; rsvpId: string; checkedInAt: Date; overridden: boolean; placesTaken: number; capacity: number | null }
  /** A waitlisted registration confirmed and checked in. */
  | { state: "promoted"; rsvpId: string; checkedInAt: Date; overridden: boolean; placesTaken: number; capacity: number | null }
  /** The pass already had a confirmed registration here: an ordinary check-in. */
  | { state: "checked-in"; rsvpId: string; checkedInAt: Date }
  | { state: "already-checked-in"; rsvpId: string; checkedInAt: Date }
  /** No room, and no override (or not allowed to): nothing was created. */
  | { state: "full"; placesTaken: number; capacity: number | null }
  /** Walk-ins are off for this event or this station: answer "Not registered". */
  | { state: "not-allowed" }
  /** Not a pass of this event's group: answer like an unknown ticket. */
  | { state: "unknown" }
  /** The event is not published (draft or cancelled). */
  | { state: "closed" }
  /** An existing registration that can't be checked in (pending approval, rejected). */
  | { state: "ineligible"; status: RsvpStatus }
  /** The per-day check-in settings changed mid-scan; nothing was written. */
  | { state: "settings-changed" };

class RollBack extends Error {
  constructor(readonly outcome: WalkInAdmission) {
    super("walk-in rolled back");
  }
}

export const WALK_IN_CLOSED = "This event isn't open, so nobody can be added at the door.";

/**
 * Admits a pass holder at the door. Under the Event row lock it re-reads the
 * entry settings, counts confirmed places, and either creates a CONFIRMED
 * walk-in registration (or confirms a waitlisted one) and checks it in in the
 * same transaction, or answers "full" and writes nothing. An existing
 * confirmed registration is simply checked in, so a repeated scan or a second
 * device gets "already checked in", never a second registration. A capacity
 * override is recorded in the audit log in the same transaction.
 *
 * `day` is the per-day check-in day for events that use it (the desk's chosen
 * day or the station's today, docs/DAILY_CHECK_IN.md), otherwise null.
 */
export async function admitWalkIn(
  eventId: string,
  code: string,
  actor: WalkInActor,
  opts: { overrideCapacity: boolean; day: CheckInDayDate | null; source: Extract<CheckInSource, "online" | "venue-station">; now?: Date },
): Promise<WalkInAdmission> {
  const now = opts.now ?? new Date();
  const actorUserId = actor.kind === "desk" ? actor.userId : null;
  let committed: { outcome: WalkInAdmission; afterCommit: () => void; webhooks: Array<() => void> };
  try {
    committed = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
      await setRsvpChangeReason(tx, "walk-in");
      const event = await tx.event.findUnique({ where: { id: eventId }, select: walkInEventSelect });
      if (!event) return { outcome: { state: "unknown" }, afterCommit: () => {}, webhooks: [] };
      const pass = await findGroupPass(tx, event, code);
      if (!pass) return { outcome: { state: "unknown" }, afterCommit: () => {}, webhooks: [] };
      const existing = await tx.rSVP.findUnique({ where: { eventId_passId: { eventId: event.id, passId: pass.id } }, select: { id: true, status: true } });
      const webhooks: Array<() => void> = [];

      let rsvpId: string;
      let kind: "added" | "promoted" | "registered";
      let overridden = false;
      if (existing?.status === RsvpStatus.CONFIRMED) {
        // Registered already: an ordinary check-in, whatever the entry mode.
        rsvpId = existing.id;
        kind = "registered";
      } else {
        if (!actorCanAdmit(event, actor)) return { outcome: { state: "not-allowed" }, afterCommit: () => {}, webhooks: [] };
        if (event.status !== EventStatus.PUBLISHED) return { outcome: { state: "closed" }, afterCommit: () => {}, webhooks: [] };
        if (existing && existing.status !== RsvpStatus.WAITLISTED) return { outcome: { state: "ineligible", status: existing.status }, afterCommit: () => {}, webhooks: [] };
        const taken = await countConfirmedPlaces(tx, event.id);
        if (!walkInRoom(event, taken)) {
          if (!opts.overrideCapacity || !(await actorCanOverride(tx, event, actor))) {
            return { outcome: { state: "full", placesTaken: taken, capacity: event.capacity }, afterCommit: () => {}, webhooks: [] };
          }
          overridden = true;
        }
        if (existing) {
          await tx.rSVP.update({ where: { id: existing.id }, data: { status: RsvpStatus.CONFIRMED } });
          rsvpId = existing.id;
          kind = "promoted";
          webhooks.push(() => emitWebhookEvent({ type: "registration.status_changed", rsvpId: existing.id, status: RsvpStatus.CONFIRMED, previousStatus: RsvpStatus.WAITLISTED }));
        } else {
          const created = await tx.rSVP.create({
            data: { eventId: event.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: pass.booking.contactEmail, guestName: pass.name, status: RsvpStatus.CONFIRMED, isWalkIn: true },
            select: { id: true },
          });
          rsvpId = created.id;
          kind = "added";
          webhooks.push(() => emitWebhookEvent({ type: "registration.created", rsvpId: created.id }));
        }
        if (overridden) {
          await recordAuditEvent({
            client: tx,
            action: "EVENT_WALK_IN_CAPACITY_OVERRIDE",
            actorUserId,
            organisationId: event.organisationId,
            targetType: "RSVP",
            targetId: rsvpId,
            metadata: { eventId: event.id, placesTaken: taken, capacity: event.capacity, viaStation: actor.kind === "station", promotedFromWaitlist: kind === "promoted" },
          });
        }
      }

      const checkIn = await commitCheckInProjectionTx(tx, { rsvpId, actorUserId, source: opts.source, checkedInAt: now, force: false, day: opts.day });
      const result = checkIn.result;
      // Never leave a new walk-in registration without its check-in.
      if (result.state === "settings-changed") throw new RollBack({ state: "settings-changed" });
      if (result.state === "missing") throw new RollBack({ state: "unknown" });
      if (result.state === "ineligible") throw new RollBack({ state: "ineligible", status: result.status });
      if (kind === "registered") {
        return {
          outcome: result.state === "checked-in" ? { state: "checked-in", rsvpId, checkedInAt: result.checkedInAt } : { state: "already-checked-in", rsvpId, checkedInAt: result.checkedInAt },
          afterCommit: checkIn.afterCommit,
          webhooks,
        };
      }
      const placesTaken = await countConfirmedPlaces(tx, event.id);
      return {
        outcome: { state: kind, rsvpId, checkedInAt: result.checkedInAt, overridden, placesTaken, capacity: event.capacity },
        afterCommit: checkIn.afterCommit,
        webhooks,
      };
    });
  } catch (error) {
    if (error instanceof RollBack) return error.outcome;
    // Two first scans racing on a stale plan can only meet the (eventId, passId)
    // unique key if the Event lock were bypassed; answer like a repeat scan.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { state: "unknown" };
    throw error;
  }
  for (const emit of committed.webhooks) emit();
  committed.afterCommit();
  return committed.outcome;
}
