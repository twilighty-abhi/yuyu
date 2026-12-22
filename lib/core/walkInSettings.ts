import "server-only";

import { EventEntryMode, EventPermission, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { canAccessEvent } from "@/lib/eventAccess";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { isOrgAdmin } from "@/lib/permissions";
import { MAX_WALK_IN_PLACES } from "@/lib/walkInRules";
import type { ActionResult } from "@/app/actions/org";

/**
 * Walk-in entry settings (docs/EVENT_GROUPS.md, "Walk-in entry"). Admission
 * itself lives in lib/core/walkInEntry.ts.
 */

const NO_PERMISSION = "You do not have permission to change check-in settings for this event.";
const NOT_GROUPED = "Walk-in entry is for events in an event group, because people are added by scanning their pass.";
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

/**
 * How people get into a grouped event: registration only (default), walk-in
 * only, or both, plus the places held back for the door in BOTH. Needs the
 * event's EDIT_DETAILS grant (owners and admins have it), like the other
 * check-in settings. Runs under the Event row lock so it serialises with
 * registrations and walk-ins.
 */
export async function setEntryModeForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<EntryModeSetting>> {
  const parsed = entryModeSettingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid entry setting." };
  const ctx = await resolveEventForSetting(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  if (!(await canAccessEvent({ userId: ctx.actorUserId, organisationId: ctx.organisationId, eventId: ctx.eventId, permission: EventPermission.EDIT_DETAILS }))) {
    return { ok: false, error: NO_PERMISSION };
  }
  const { entryMode } = parsed.data;
  const walkInPlaces = entryMode === EventEntryMode.BOTH ? (parsed.data.walkInPlaces ?? null) : null;

  let saved: EntryModeSetting;
  try {
    saved = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.eventId} FOR UPDATE`;
      const current = await tx.event.findUniqueOrThrow({ where: { id: ctx.eventId }, select: { eventGroupId: true, capacity: true } });
      if (!current.eventGroupId && entryMode !== EventEntryMode.REGISTRATION_ONLY) throw new SettingRefusal(NOT_GROUPED);
      if (walkInPlaces != null) {
        if (current.capacity == null) throw new SettingRefusal(NEEDS_CAPACITY);
        if (walkInPlaces >= current.capacity) throw new SettingRefusal(PLACES_ABOVE_CAPACITY);
      }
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
    metadata: { entryMode: saved.entryMode, walkInPlaces: saved.walkInPlaces },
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
  const membership = await prisma.membership.findUnique({ where: { userId_organisationId: { userId: ctx.actorUserId, organisationId: ctx.organisationId } }, select: { role: true } });
  if (!membership || !isOrgAdmin(membership.role)) return { ok: false, error: "Only organisation owners and admins can change what the door station may do." };
  const admit = parsed.data.stationCanAdmitWalkIns;
  const override = admit && parsed.data.stationCanOverrideCapacity;

  let saved: EntryModeSetting;
  try {
    saved = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.eventId} FOR UPDATE`;
      const current = await tx.event.findUniqueOrThrow({ where: { id: ctx.eventId }, select: { eventGroupId: true } });
      if (!current.eventGroupId && admit) throw new SettingRefusal(NOT_GROUPED);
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
