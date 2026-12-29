import "server-only";

import { randomUUID } from "node:crypto";
import { Prisma, type RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { publishTicketCheckedIn } from "@/lib/ticketCheckInEvents";
import { emitWebhookEvent, type RsvpWebhookSnapshot } from "@/lib/webhooks/emit";
import { recordAuditEvent } from "@/lib/audit";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { checkInDayToDbDate, eventCheckInDays, isCheckInDayDate, type CheckInDayDate } from "@/lib/checkInDays";
import { promoteWaitlistedTx, undoneWalkInMovesWaitlist } from "@/lib/eventPlaces";
import { CHECK_IN_SETTINGS_CHANGED } from "@/lib/transactionBusy";

/** Must match the `CheckInEvent_known_source` database constraint. "api" is a machine API client (lib/core/actor.ts). */
export type CheckInSource = "online" | "offline-sync" | "venue-station" | "mobile-scan" | "mobile-manual" | "api";

/** A webhook/live-update day, fixed at commit time so later setting changes can't alter it. */
export type CommittedCheckInDay = { date: CheckInDayDate; number: number };

export type CheckInCommitResult =
  | { state: "checked-in"; checkedInAt: Date; day?: CheckInDayDate }
  | { state: "already-checked-in"; checkedInAt: Date; day?: CheckInDayDate }
  | { state: "ineligible"; status: RsvpStatus }
  | { state: "missing" }
  /**
   * The event's per-day check-in setting, dates or time zone changed between
   * resolving the day and committing (docs/DAILY_CHECK_IN.md). Nothing was
   * written; the caller shows CHECK_IN_SETTINGS_CHANGED and the operator retries.
   */
  | { state: "settings-changed" };

export { CHECK_IN_SETTINGS_CHANGED };

/** Thrown by an undo that raced a settings change; callers map it to CHECK_IN_SETTINGS_CHANGED. */
export class CheckInSettingsChangedError extends Error {
  constructor() {
    super(CHECK_IN_SETTINGS_CHANGED);
    this.name = "CheckInSettingsChangedError";
  }
}

type CheckInParams = {
  rsvpId: string;
  actorUserId: string | null;
  /** A machine API client that made the check-in (source "api"); recorded on the CheckInEvent history row. */
  actorApiClientId?: string | null;
  source: CheckInSource;
  checkedInAt: Date;
  force: boolean;
  /**
   * For events with per-day check-in (docs/DAILY_CHECK_IN.md): the operating
   * day this check-in counts for, from `resolveCheckInDay`. Omitted or null:
   * the whole-event check-in, exactly as before.
   */
  day?: CheckInDayDate | null;
};

type UndoParams = {
  rsvpId: string;
  actorUserId: string | null;
  /** As for CheckInParams. */
  actorApiClientId?: string | null;
  source: "online" | "venue-station" | "mobile-scan" | "mobile-manual" | "api";
  /** The day whose check-in to undo, for events with per-day check-in. */
  day?: CheckInDayDate | null;
  /**
   * The PIN door station only (docs/SECURITY.md): undo only a check-in that
   * a station made at or after this time (else `StationUndoRefusedError`),
   * and delete a walk-in registration only when a station added it at or
   * after this time; an older walk-in keeps its registration. Every signed-in
   * surface leaves it out and keeps the unrestricted undo.
   */
  stationSince?: Date;
};

/**
 * The door station may undo only its own recent check-ins (`stationSince`).
 * Thrown inside the undo transaction, so nothing is written; callers answer
 * with `STATION_UNDO_REFUSED`.
 */
export class StationUndoRefusedError extends Error {
  constructor() {
    super("STATION_UNDO_REFUSED");
    this.name = "StationUndoRefusedError";
  }
}

/**
 * Work inside a caller's transaction. Nothing leaves the process until the
 * caller has committed and then calls `afterCommit()`, which publishes the
 * live ticket update and the webhook only for a real change. Walk-in entry
 * (docs/EVENT_GROUPS.md) uses this to create a registration and check it in
 * atomically.
 */
export type CommittedInTx<T> = { result: T; afterCommit: () => void };

type LockedCheckInMode = { daily: boolean; days: Map<CheckInDayDate, number> };

/**
 * Re-reads the event's check-in mode under FOR KEY SHARE, inside the commit
 * transaction. Turning per-day check-in on or off and editing dates take the
 * same Event row FOR UPDATE (which conflicts with FOR KEY SHARE), so a scan
 * resolved against stale settings either waits for them and is checked here,
 * or commits first and is seen by them. Capacity paths that only count
 * places (group bookings, FOR NO KEY UPDATE) do not conflict with it, so a
 * door scan never queues behind a booking. Every writer of these columns
 * takes FOR UPDATE explicitly; a plain UPDATE would not be excluded.
 * Series-occurrence registrations have no Event row: whole-event only.
 */
async function lockCheckInMode(tx: Prisma.TransactionClient, rsvpId: string): Promise<LockedCheckInMode | null> {
  const rows = await tx.$queryRaw<Array<{ dailyCheckIn: boolean; startDateTime: Date; endDateTime: Date; timezone: string; checkInDayStartMinute: number }>>`
    SELECT e."dailyCheckIn", e."startDateTime", e."endDateTime", e."timezone", e."checkInDayStartMinute"
    FROM "Event" e INNER JOIN "RSVP" r ON r."eventId" = e."id"
    WHERE r."id" = ${rsvpId}
    FOR KEY SHARE OF e
  `;
  const event = rows[0];
  if (!event) return null;
  if (!event.dailyCheckIn) return { daily: false, days: new Map() };
  return { daily: true, days: new Map(eventCheckInDays(event).map((day) => [day.date, day.number])) };
}

/**
 * Whether a day resolved before the transaction still fits the locked mode.
 * With no event row (a missing registration, or a series occurrence) the
 * normal path answers "missing" or "ineligible" itself.
 */
function modeMatches(mode: LockedCheckInMode | null, day: CheckInDayDate | null): boolean {
  if (!mode) return true;
  if (!mode.daily) return day === null;
  return day !== null && mode.days.has(day);
}

function statusesFor(force: boolean): readonly RsvpStatus[] {
  return force ? (["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL"] as const) : (["CONFIRMED"] as const);
}

async function wholeEventCheckInTx(tx: Prisma.TransactionClient, params: CheckInParams): Promise<CheckInCommitResult> {
  const updated = await tx.rSVP.updateMany({
    where: { id: params.rsvpId, checkedInAt: null, status: { in: [...statusesFor(params.force)] } },
    data: { checkedInAt: params.checkedInAt },
  });
  if (updated.count === 1) {
    await tx.checkInEvent.create({
      data: {
        rsvpId: params.rsvpId,
        actorUserId: params.actorUserId,
        actorApiClientId: params.actorApiClientId ?? null,
        action: "CHECKED_IN",
        source: params.source,
        occurredAt: params.checkedInAt,
      },
    });
    return { state: "checked-in", checkedInAt: params.checkedInAt };
  }
  const current = await tx.rSVP.findUnique({ where: { id: params.rsvpId }, select: { checkedInAt: true, status: true } });
  if (!current) return { state: "missing" };
  if (current.checkedInAt) return { state: "already-checked-in", checkedInAt: current.checkedInAt };
  return { state: "ineligible", status: current.status };
}

/**
 * One day's check-in. Locking the eligible RSVP row first makes two devices
 * scanning the same person queue behind each other; the (rsvpId, day) unique
 * key admits exactly one row per day. Only a new day row moves
 * `RSVP.checkedInAt`, which keeps the earliest check-in on record ("has
 * attended").
 */
async function dayCheckInTx(tx: Prisma.TransactionClient, params: CheckInParams & { day: CheckInDayDate }): Promise<CheckInCommitResult> {
  const at = sqlUtcTimestamp(params.checkedInAt);
  const statuses = Prisma.join(statusesFor(params.force).map((status) => Prisma.sql`${status}::"RsvpStatus"`));
  const eligible = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "RSVP"
    WHERE "id" = ${params.rsvpId} AND "eventId" IS NOT NULL AND "status" IN (${statuses})
    FOR UPDATE
  `;
  if (eligible.length === 0) {
    const current = await tx.rSVP.findUnique({ where: { id: params.rsvpId }, select: { status: true } });
    return current ? { state: "ineligible", status: current.status } : { state: "missing" };
  }
  const inserted = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "RsvpDayCheckIn" ("id", "eventId", "rsvpId", "day", "checkedInAt", "actorUserId", "source")
    SELECT ${randomUUID()}, r."eventId", r."id", ${params.day}::date, ${at}, ${params.actorUserId}, ${params.source}
    FROM "RSVP" r WHERE r."id" = ${params.rsvpId}
    ON CONFLICT ("rsvpId", "day") DO NOTHING
    RETURNING "id"
  `;
  if (inserted.length === 1) {
    await tx.$executeRaw`UPDATE "RSVP" SET "checkedInAt" = LEAST(COALESCE("checkedInAt", ${at}), ${at}) WHERE "id" = ${params.rsvpId}`;
    await tx.checkInEvent.create({
      data: {
        rsvpId: params.rsvpId,
        actorUserId: params.actorUserId,
        actorApiClientId: params.actorApiClientId ?? null,
        action: "CHECKED_IN",
        source: params.source,
        occurredAt: params.checkedInAt,
        day: checkInDayToDbDate(params.day),
      },
    });
    return { state: "checked-in", checkedInAt: params.checkedInAt, day: params.day };
  }
  const existing = await tx.rsvpDayCheckIn.findUnique({
    where: { rsvpId_day: { rsvpId: params.rsvpId, day: checkInDayToDbDate(params.day) } },
    select: { checkedInAt: true },
  });
  return { state: "already-checked-in", checkedInAt: existing?.checkedInAt ?? params.checkedInAt, day: params.day };
}

/** The check-in inside a caller's transaction; see `CommittedInTx`. */
export async function commitCheckInProjectionTx(tx: Prisma.TransactionClient, params: CheckInParams): Promise<CommittedInTx<CheckInCommitResult>> {
  const day = params.day ?? null;
  if (day !== null && !isCheckInDayDate(day)) throw new Error("Invalid check-in day.");
  const mode = await lockCheckInMode(tx, params.rsvpId);
  if (!modeMatches(mode, day)) return { result: { state: "settings-changed" }, afterCommit: () => {} };
  const result = day === null ? await wholeEventCheckInTx(tx, params) : await dayCheckInTx(tx, { ...params, day });
  const committedDay: CommittedCheckInDay | null = day && mode ? { date: day, number: mode.days.get(day)! } : null;
  return {
    result,
    afterCommit: () => {
      if (result.state !== "checked-in") return;
      publishTicketCheckedIn({ rsvpId: params.rsvpId, checkedInAt: result.checkedInAt, ...(result.day ? { day: result.day } : {}) });
      emitWebhookEvent({ type: "checkin.created", rsvpId: params.rsvpId, checkedInAt: result.checkedInAt, ...(committedDay ? { day: committedDay } : {}) });
    },
  };
}

/**
 * Atomically combines current eligibility, the RSVP projection, and immutable
 * history. A status transition or cancellation racing the scan cannot be
 * admitted using a stale preview.
 *
 * Every path that sets `RSVP.checkedInAt` (online scan/manual, offline sync,
 * venue station, mobile apps) goes through here, so the realtime ticket notification is
 * published once, only for a real transition, and only after the transaction
 * has committed.
 */
export async function commitCheckInProjection(params: CheckInParams): Promise<CheckInCommitResult> {
  const committed = await prisma.$transaction((tx) => commitCheckInProjectionTx(tx, params));
  committed.afterCommit();
  return committed.result;
}

async function wholeEventUndoTx(tx: Prisma.TransactionClient, params: UndoParams): Promise<boolean> {
  const changed = await tx.rSVP.updateMany({
    where: { id: params.rsvpId, checkedInAt: { not: null } },
    data: { checkedInAt: null },
  });
  if (changed.count !== 1) return false;
  await tx.checkInEvent.create({
    data: {
      rsvpId: params.rsvpId,
      actorUserId: params.actorUserId,
      actorApiClientId: params.actorApiClientId ?? null,
      action: "CHECK_IN_UNDONE",
      source: params.source,
    },
  });
  return true;
}

/**
 * Undo one day's check-in. Locks the RSVP row (the same lock a scan's UPDATE
 * takes), removes only that day, and moves `RSVP.checkedInAt` to the earliest
 * remaining day (null when none is left). Other days are never touched.
 */
async function dayUndoTx(tx: Prisma.TransactionClient, params: UndoParams & { day: CheckInDayDate }): Promise<boolean> {
  await tx.$queryRaw`SELECT "id" FROM "RSVP" WHERE "id" = ${params.rsvpId} FOR UPDATE`;
  const removed = await tx.rsvpDayCheckIn.deleteMany({ where: { rsvpId: params.rsvpId, day: checkInDayToDbDate(params.day) } });
  if (removed.count !== 1) return false;
  const earliest = await tx.rsvpDayCheckIn.aggregate({ where: { rsvpId: params.rsvpId }, _min: { checkedInAt: true } });
  await tx.rSVP.update({ where: { id: params.rsvpId }, data: { checkedInAt: earliest._min.checkedInAt ?? null } });
  await tx.checkInEvent.create({
    data: {
      rsvpId: params.rsvpId,
      actorUserId: params.actorUserId,
      actorApiClientId: params.actorApiClientId ?? null,
      action: "CHECK_IN_UNDONE",
      source: params.source,
      day: checkInDayToDbDate(params.day),
    },
  });
  return true;
}

/**
 * A walk-in registration added at the door (docs/EVENT_GROUPS.md, "Walk-in
 * entry"; docs/FEATURES.md, "On-the-spot registration") exists only because
 * of its check-in: once its last check-in is undone it is deleted,
 * which frees the place. Runs in the undo transaction, which holds the Event
 * row FOR UPDATE for a walk-in (`lockWalkInEvent`), so neither a walk-in
 * admission nor an online booking can count around it. In events that take
 * online registration the freed place then moves the waitlist, exactly as a
 * cancellation does; in walk-in only events it is for the next person at the
 * door. Returns the snapshot for the cancellation webhook, or null.
 */
async function removeUndoneWalkInTx(tx: Prisma.TransactionClient, rsvpId: string, actorUserId: string | null, actorApiClientId: string | null, stationSince: Date | null): Promise<{ removed: RsvpWebhookSnapshot; promotedIds: string[] } | null> {
  const row = await tx.rSVP.findUnique({
    where: { id: rsvpId },
    select: { id: true, isWalkIn: true, registeredAtDoor: true, status: true, checkedInAt: true, eventId: true, eventInstanceId: true, userId: true, guestName: true, createdAt: true, event: { select: { organisationId: true, title: true, eventGroupId: true, entryMode: true } } },
  });
  // Someone who registered on their own phone through the door registration
  // link (docs/FEATURES.md, "On-the-spot registration") keeps their registration.
  if (!row?.isWalkIn || row.registeredAtDoor || row.checkedInAt) return null;
  // The door station removes only a walk-in a station added within its undo
  // window: one added at a desk, by the app or earlier keeps its registration.
  if (stationSince && !(await stationAddedWalkInTx(tx, row.id, row.createdAt, stationSince))) return null;
  await setRsvpChangeReason(tx, "walk-in-undo");
  await tx.rSVP.delete({ where: { id: row.id } });
  const promotedIds =
    row.eventId && row.event && row.status === "CONFIRMED" && undoneWalkInMovesWaitlist(row.event)
      ? await promoteWaitlistedTx(tx, { eventId: row.eventId }, row.event.title)
      : [];
  await recordAuditEvent({
    client: tx,
    action: "EVENT_WALK_IN_REMOVED",
    actorUserId,
    actorApiClientId,
    organisationId: row.event?.organisationId ?? null,
    targetType: "RSVP",
    targetId: row.id,
    metadata: { eventId: row.eventId },
  });
  return { removed: { id: row.id, eventId: row.eventId, eventInstanceId: row.eventInstanceId, userId: row.userId, guestName: row.guestName, createdAt: row.createdAt, checkedInAt: null }, promotedIds };
}

/**
 * Undoing a walk-in's check-in may delete the registration and promote from
 * the waitlist, which counts places: take the Event row FOR UPDATE first (the
 * lock a walk-in admission takes; a booking's FOR NO KEY UPDATE also
 * conflicts with it), before `lockCheckInMode`'s FOR KEY SHARE, so the lock
 * is never upgraded mid-transaction. `isWalkIn` is set
 * when the registration is created and never changes.
 */
async function lockWalkInEvent(tx: Prisma.TransactionClient, rsvpId: string): Promise<void> {
  const row = await tx.rSVP.findUnique({ where: { id: rsvpId }, select: { isWalkIn: true, eventId: true } });
  if (row?.isWalkIn && row.eventId) await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${row.eventId} FOR UPDATE`;
}

/**
 * A walk-in is created together with its first check-in, in one transaction
 * (lib/core/walkInEntry.ts, lib/core/standaloneWalkIns.ts): a station added
 * it when that first check-in's source is `venue-station`.
 */
async function stationAddedWalkInTx(tx: Prisma.TransactionClient, rsvpId: string, createdAt: Date, since: Date): Promise<boolean> {
  if (createdAt.getTime() < since.getTime()) return false;
  const first = await tx.checkInEvent.findFirst({
    where: { rsvpId, action: "CHECKED_IN" },
    orderBy: [{ recordedAt: { sort: "asc", nulls: "first" } }, { occurredAt: "asc" }],
    select: { source: true },
  });
  return first?.source === "venue-station";
}

/**
 * The door station's undo rule (`UndoParams.stationSince`): the check-in
 * being undone must be one a station made at or after `since`. Locks the
 * RSVP row first, the lock the check-in and the undo themselves take, so the
 * check-in can't change between this read and the undo. A guest who is not
 * checked in (for `day`) passes, and the undo then answers "not checked in".
 */
async function assertStationMayUndoTx(tx: Prisma.TransactionClient, rsvpId: string, day: CheckInDayDate | null, since: Date): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "RSVP" WHERE "id" = ${rsvpId} FOR UPDATE`;
  let made: { source: string; at: Date } | null;
  if (day === null) {
    const current = await tx.rSVP.findUnique({ where: { id: rsvpId }, select: { checkedInAt: true } });
    if (!current?.checkedInAt) return;
    // The latest whole-event check-in is the one in force: another can only follow an undo.
    const latest = await tx.checkInEvent.findFirst({
      where: { rsvpId, action: "CHECKED_IN", day: null },
      orderBy: [{ recordedAt: { sort: "desc", nulls: "last" } }, { occurredAt: "desc" }],
      select: { source: true, occurredAt: true },
    });
    made = latest ? { source: latest.source, at: latest.occurredAt } : null;
  } else {
    const row = await tx.rsvpDayCheckIn.findUnique({ where: { rsvpId_day: { rsvpId, day: checkInDayToDbDate(day) } }, select: { source: true, checkedInAt: true } });
    if (!row) return;
    made = { source: row.source, at: row.checkedInAt };
  }
  if (!made || made.source !== "venue-station" || made.at.getTime() < since.getTime()) throw new StationUndoRefusedError();
}

export type UndoOutcome = { undone: boolean; walkInRemoved: boolean };

/** The undo inside a caller's transaction; see `CommittedInTx`. `walkInRemoved` says a walk-in registration was deleted with it. */
export async function commitUndoCheckInProjectionTx(tx: Prisma.TransactionClient, params: UndoParams): Promise<CommittedInTx<boolean> & { walkInRemoved: boolean }> {
  const day = params.day ?? null;
  if (day !== null && !isCheckInDayDate(day)) throw new Error("Invalid check-in day.");
  await lockWalkInEvent(tx, params.rsvpId);
  const mode = await lockCheckInMode(tx, params.rsvpId);
  if (!modeMatches(mode, day)) throw new CheckInSettingsChangedError();
  if (params.stationSince) await assertStationMayUndoTx(tx, params.rsvpId, day, params.stationSince);
  const undone = day === null ? await wholeEventUndoTx(tx, params) : await dayUndoTx(tx, { ...params, day });
  const walkIn = undone ? await removeUndoneWalkInTx(tx, params.rsvpId, params.actorUserId, params.actorApiClientId ?? null, params.stationSince ?? null) : null;
  const removed = walkIn?.removed ?? null;
  const promotedIds = walkIn?.promotedIds ?? [];
  const committedDay: CommittedCheckInDay | null = day && mode ? { date: day, number: mode.days.get(day)! } : null;
  return {
    result: undone,
    walkInRemoved: removed !== null,
    afterCommit: () => {
      if (undone) emitWebhookEvent({ type: "checkin.undone", rsvpId: params.rsvpId, undoneAt: new Date(), ...(committedDay ? { day: committedDay } : {}) });
      if (removed) emitWebhookEvent({ type: "registration.status_changed", rsvpId: removed.id, status: "CANCELLED", previousStatus: "CONFIRMED", snapshot: removed });
      for (const promotedId of promotedIds) emitWebhookEvent({ type: "registration.status_changed", rsvpId: promotedId, status: "CONFIRMED", previousStatus: "WAITLISTED" });
    },
  };
}

export async function commitUndoCheckInProjection(params: UndoParams) {
  return (await commitUndoCheckInProjectionDetailed(params)).undone;
}

/** Like `commitUndoCheckInProjection`, also saying whether a walk-in registration was removed. */
export async function commitUndoCheckInProjectionDetailed(params: UndoParams): Promise<UndoOutcome> {
  const committed = await prisma.$transaction((tx) => commitUndoCheckInProjectionTx(tx, params));
  committed.afterCommit();
  return { undone: committed.result, walkInRemoved: committed.walkInRemoved };
}
