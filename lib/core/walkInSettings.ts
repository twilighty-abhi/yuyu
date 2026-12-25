import "server-only";

import { EventEntryMode, Prisma } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { DEFAULT_DOOR_OPENS_MINUTES, MAX_DOOR_OPENS_MINUTES, MAX_WALK_IN_PLACES, takesStandaloneWalkIns, walkInSettingRefusal } from "@/lib/walkInRules";
import { doorRegistrationPath, generateDoorKey } from "@/lib/doorRegistrationKey";
import type { ActionResult } from "@/app/actions/org";

/**
 * Walk-in entry settings (docs/EVENT_GROUPS.md, "Walk-in entry", and
 * docs/FEATURES.md, "On-the-spot registration"), including the door
 * registration link of individual events outside a group. Admission lives in
 * lib/core/walkInEntry.ts (pass scans) and lib/core/standaloneWalkIns.ts.
 */
const NEEDS_CAPACITY = "Set the event's capacity before holding places for walk-ins.";
const PLACES_ABOVE_CAPACITY = "Hold back fewer places for walk-ins than the event's capacity.";

export const entryModeSettingSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(128),
    eventId: z.string().trim().min(1).max(64),
    entryMode: z.nativeEnum(EventEntryMode),
    /** BOTH only: places held back from online registration; null or omitted holds none. */
    walkInPlaces: z.number().int().min(1).max(MAX_WALK_IN_PLACES).nullable().optional(),
  })
  .strict();

export const stationWalkInSettingSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(128),
    eventId: z.string().trim().min(1).max(64),
    stationCanAdmitWalkIns: z.boolean(),
    stationCanOverrideCapacity: z.boolean(),
  })
  .strict();

export type EntryModeSetting = {
  entryMode: EventEntryMode;
  walkInPlaces: number | null;
  stationCanAdmitWalkIns: boolean;
  stationCanOverrideCapacity: boolean;
};

class SettingRefusal extends Error {}

const settingSelect = { entryMode: true, walkInPlaces: true, stationCanAdmitWalkIns: true, stationCanOverrideCapacity: true } satisfies Prisma.EventSelect;

async function resolveEventForSetting(actorUserId: string | null, organisationSlug: string, eventId: string) {
  if (!actorUserId) return { ok: false as const, error: "You must be signed in." };
  if (await isActionRateLimited("action", actorUserId)) return { ok: false as const, error: "Too many updates. Please try again later." };
  const organisation = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true } });
  const event = organisation ? await prisma.event.findFirst({ where: { id: eventId, organisationId: organisation.id }, select: { id: true } }) : null;
  if (!organisation || !event) return { ok: false as const, error: "Event not found." };
  return { ok: true as const, organisationId: organisation.id, eventId: event.id, actorUserId };
}

const NOT_ADMIN_ENTRY = "Only people who manage every event can change walk-in entry for this event.";

/** `events.manage` (owners, admins, or a custom role with it). */
async function isOrganisationAdmin(userId: string, organisationId: string) {
  return hasOrgPermission(await getMembership(userId, organisationId), "events.manage");
}

/**
 * How people get into an event: registration only (default), walk-in only,
 * or both, plus the places held back for the door in BOTH. Grouped events
 * and individual events outside a group; team events stay registration
 * only. Turning walk-ins off also turns off the door registration link. This changes
 * who can register and how many places online registration gets, so like the
 * event group itself and the door-station switches it needs an organisation
 * owner or admin; a co-organiser's EDIT_DETAILS grant is not enough. Runs
 * under the Event row lock so it serialises with registrations and walk-ins.
 */
export async function setEntryModeForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<EntryModeSetting>> {
  const parsed = entryModeSettingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid entry setting." };
  const ctx = await resolveEventForSetting(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  if (!(await isOrganisationAdmin(ctx.actorUserId, ctx.organisationId))) return { ok: false, error: NOT_ADMIN_ENTRY };
  const { entryMode } = parsed.data;
  const walkInPlaces = entryMode === EventEntryMode.BOTH ? (parsed.data.walkInPlaces ?? null) : null;

  let saved: EntryModeSetting;
  let doorLinkTurnedOff = false;
  try {
    saved = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.eventId} FOR UPDATE`;
      const current = await tx.event.findUniqueOrThrow({ where: { id: ctx.eventId }, select: { eventGroupId: true, capacity: true, registrationMode: true } });
      const refusal = walkInSettingRefusal(current);
      if (refusal && entryMode !== EventEntryMode.REGISTRATION_ONLY) throw new SettingRefusal(refusal);
      if (walkInPlaces != null) {
        if (current.capacity == null) throw new SettingRefusal(NEEDS_CAPACITY);
        if (walkInPlaces >= current.capacity) throw new SettingRefusal(PLACES_ABOVE_CAPACITY);
      }
      // Registration only: the door registration link stops with the walk-ins.
      if (entryMode === EventEntryMode.REGISTRATION_ONLY) doorLinkTurnedOff = (await tx.eventDoorRegistration.deleteMany({ where: { eventId: ctx.eventId } })).count > 0;
      return tx.event.update({ where: { id: ctx.eventId }, data: { entryMode, walkInPlaces }, select: settingSelect });
    });
  } catch (error) {
    if (error instanceof SettingRefusal) return { ok: false, error: error.message };
    throw error;
  }
  await recordAuditEvent({
    action: "EVENT_ENTRY_MODE_UPDATED",
    actorUserId: ctx.actorUserId,
    organisationId: ctx.organisationId,
    targetType: "Event",
    targetId: ctx.eventId,
    metadata: { entryMode: saved.entryMode, walkInPlaces: saved.walkInPlaces, ...(doorLinkTurnedOff ? { doorLinkTurnedOff: true } : {}) },
  });
  return { ok: true, data: saved };
}

/**
 * What the PIN door station may do with walk-ins. The station is anonymous
 * (anyone with the PIN), so like the station itself only organisation owners
 * and admins can change this. Overriding capacity needs admitting.
 */
export async function setStationWalkInsForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<EntryModeSetting>> {
  const parsed = stationWalkInSettingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid station setting." };
  const ctx = await resolveEventForSetting(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  if (!(await isOrganisationAdmin(ctx.actorUserId, ctx.organisationId))) return { ok: false, error: "Only people who manage every event can change what the door station may do." };
  const admit = parsed.data.stationCanAdmitWalkIns;
  const override = admit && parsed.data.stationCanOverrideCapacity;

  let saved: EntryModeSetting;
  try {
    saved = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.eventId} FOR UPDATE`;
      const current = await tx.event.findUniqueOrThrow({ where: { id: ctx.eventId }, select: { eventGroupId: true, registrationMode: true } });
      const refusal = walkInSettingRefusal(current);
      if (refusal && admit) throw new SettingRefusal(refusal);
      return tx.event.update({ where: { id: ctx.eventId }, data: { stationCanAdmitWalkIns: admit, stationCanOverrideCapacity: override }, select: settingSelect });
    });
  } catch (error) {
    if (error instanceof SettingRefusal) return { ok: false, error: error.message };
    throw error;
  }
  await recordAuditEvent({
    action: "EVENT_STATION_WALK_INS_UPDATED",
    actorUserId: ctx.actorUserId,
    organisationId: ctx.organisationId,
    targetType: "Event",
    targetId: ctx.eventId,
    metadata: { stationCanAdmitWalkIns: saved.stationCanAdmitWalkIns, stationCanOverrideCapacity: saved.stationCanOverrideCapacity },
  });
  return { ok: true, data: saved };
}

/* ---------- Door registration link (docs/FEATURES.md, "On-the-spot registration") ---------- */

export const doorLinkSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(128),
    eventId: z.string().trim().min(1).max(64),
  })
  .strict();

export const doorWindowSchema = doorLinkSchema
  .extend({
    /** Minutes before the start that the link starts working (0 to 24 hours). */
    opensMinutesBefore: z.number().int().min(0).max(MAX_DOOR_OPENS_MINUTES),
  })
  .strict();

export type DoorLinkState = { on: boolean; opensMinutesBefore: number; keyCreatedAt: string | null };

const NOT_ADMIN_DOOR = "Only people who manage every event can change the door registration link.";
const DOOR_NEEDS_WALK_INS = "Turn on walk-ins (Walk-in only, or Registration and walk-in) before making a door registration link.";

/** Locks the event and checks it takes walk-ins outside a group; returns the refusal message or null. */
async function lockedDoorRefusal(tx: Prisma.TransactionClient, eventId: string): Promise<string | null> {
  await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
  const event = await tx.event.findUniqueOrThrow({ where: { id: eventId }, select: { eventGroupId: true, entryMode: true, registrationMode: true } });
  if (event.eventGroupId) return "Events in an event group take walk-ins by scanning passes, not through a door registration link.";
  return walkInSettingRefusal(event) ?? (takesStandaloneWalkIns(event) ? null : DOOR_NEEDS_WALK_INS);
}

/**
 * Creates the event's door registration link, replacing any earlier one
 * (whose QR stops working at once). Returns the site-relative path holding
 * the raw key, shown to the organiser once; only its digest is stored, and
 * the audit entry never contains it. Owners, admins and roles with
 * `events.manage`, like the entry mode: the link lets anyone at the venue
 * register, also after online registration closed.
 */
export async function createDoorLinkForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ path: string; replaced: boolean; state: DoorLinkState }>> {
  const parsed = doorLinkSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid door link request." };
  const ctx = await resolveEventForSetting(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  if (!(await isOrganisationAdmin(ctx.actorUserId, ctx.organisationId))) return { ok: false, error: NOT_ADMIN_DOOR };
  const key = generateDoorKey();
  let result: { replaced: boolean; row: { opensMinutesBefore: number; keyCreatedAt: Date }; slug: string };
  try {
    result = await prisma.$transaction(async (tx) => {
      const refusal = await lockedDoorRefusal(tx, ctx.eventId);
      if (refusal) throw new SettingRefusal(refusal);
      const previous = await tx.eventDoorRegistration.findUnique({ where: { eventId: ctx.eventId }, select: { eventId: true } });
      const keyCreatedAt = new Date();
      const row = await tx.eventDoorRegistration.upsert({
        where: { eventId: ctx.eventId },
        create: { eventId: ctx.eventId, keyHash: key.hash, keyCreatedAt, opensMinutesBefore: DEFAULT_DOOR_OPENS_MINUTES },
        update: { keyHash: key.hash, keyCreatedAt },
        select: { opensMinutesBefore: true, keyCreatedAt: true },
      });
      const event = await tx.event.findUniqueOrThrow({ where: { id: ctx.eventId }, select: { slug: true } });
      await recordAuditEvent({
        client: tx,
        action: "EVENT_DOOR_REGISTRATION_LINK_CREATED",
        actorUserId: ctx.actorUserId,
        organisationId: ctx.organisationId,
        targetType: "Event",
        targetId: ctx.eventId,
        metadata: { replaced: previous != null },
      });
      return { replaced: previous != null, row, slug: event.slug };
    });
  } catch (error) {
    if (error instanceof SettingRefusal) return { ok: false, error: error.message };
    throw error;
  }
  return {
    ok: true,
    data: {
      path: doorRegistrationPath(parsed.data.organisationSlug, result.slug, key.raw),
      replaced: result.replaced,
      state: { on: true, opensMinutesBefore: result.row.opensMinutesBefore, keyCreatedAt: result.row.keyCreatedAt.toISOString() },
    },
  };
}

/** How long before the start the existing link starts working. */
export async function setDoorWindowForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<DoorLinkState>> {
  const parsed = doorWindowSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: `Choose between 0 and ${MAX_DOOR_OPENS_MINUTES} minutes before the start.` };
  const ctx = await resolveEventForSetting(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  if (!(await isOrganisationAdmin(ctx.actorUserId, ctx.organisationId))) return { ok: false, error: NOT_ADMIN_DOOR };
  const updated = await prisma.eventDoorRegistration.updateMany({ where: { eventId: ctx.eventId }, data: { opensMinutesBefore: parsed.data.opensMinutesBefore } });
  if (updated.count === 0) return { ok: false, error: "Make a door registration link first." };
  const row = await prisma.eventDoorRegistration.findUniqueOrThrow({ where: { eventId: ctx.eventId }, select: { opensMinutesBefore: true, keyCreatedAt: true } });
  await recordAuditEvent({
    action: "EVENT_DOOR_REGISTRATION_WINDOW_UPDATED",
    actorUserId: ctx.actorUserId,
    organisationId: ctx.organisationId,
    targetType: "Event",
    targetId: ctx.eventId,
    metadata: { opensMinutesBefore: row.opensMinutesBefore },
  });
  return { ok: true, data: { on: true, opensMinutesBefore: row.opensMinutesBefore, keyCreatedAt: row.keyCreatedAt.toISOString() } };
}

/** Turns the link off: its QR answers "not available" at once. */
export async function turnOffDoorLinkForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<DoorLinkState>> {
  const parsed = doorLinkSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid door link request." };
  const ctx = await resolveEventForSetting(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  if (!(await isOrganisationAdmin(ctx.actorUserId, ctx.organisationId))) return { ok: false, error: NOT_ADMIN_DOOR };
  const removed = await prisma.eventDoorRegistration.deleteMany({ where: { eventId: ctx.eventId } });
  if (removed.count > 0) {
    await recordAuditEvent({
      action: "EVENT_DOOR_REGISTRATION_LINK_TURNED_OFF",
      actorUserId: ctx.actorUserId,
      organisationId: ctx.organisationId,
      targetType: "Event",
      targetId: ctx.eventId,
    });
  }
  return { ok: true, data: { on: false, opensMinutesBefore: DEFAULT_DOOR_OPENS_MINUTES, keyCreatedAt: null } };
}
