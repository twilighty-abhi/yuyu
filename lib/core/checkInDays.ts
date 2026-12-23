import "server-only";
import { EventPermission, Prisma } from "@prisma/client";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { canAccessEvent } from "@/lib/eventAccess";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import type { ActionResult } from "@/app/actions/org";
import {
  MAX_CHECK_IN_DAY_START_MINUTE,
  checkInDayForInstant,
  checkInDayFromDbDate,
  checkInDayToDbDate,
  dailyCheckInIneligibility,
  eventCheckInDays,
  type CheckInDayEvent,
} from "@/lib/checkInDays";

/**
 * The "Separate check-in for each day" setting (docs/DAILY_CHECK_IN.md).
 * Changes take the Event row lock, so they serialise with event edits
 * (updateEvent) and registrations; day check-ins themselves lock the RSVP row.
 */

export const dailyCheckInSettingSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(128),
    eventId: z.string().trim().min(1).max(64),
    enabled: z.boolean(),
    dayStartMinute: z.number().int().min(0).max(MAX_CHECK_IN_DAY_START_MINUTE).optional(),
  })
  .strict();

export const LATER_DAYS_CHECKED_IN = "People have checked in on later days, so separate check-in for each day can't be turned off.";
const DAYS_WOULD_ORPHAN = "People have already checked in on days this change would remove. Undo those check-ins or keep the event's days.";
const LIST_DAYS_WOULD_ORPHAN = "A check-in list is tied to a day this change would remove. Archive or delete that list, or keep the event's days.";
const NO_PERMISSION = "You do not have permission to change check-in settings for this event.";

class SettingRefusal extends Error {}

type LockedEvent = CheckInDayEvent & { dailyCheckIn: boolean; checkInDayStartMinute: number };

async function lockEvent(tx: Prisma.TransactionClient, eventId: string): Promise<LockedEvent> {
  // Must stay an explicit FOR UPDATE: check-in commits read the mode under
  // FOR KEY SHARE (lib/checkInMutations.ts), which a plain UPDATE doesn't block.
  await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
  return tx.event.findUniqueOrThrow({
    where: { id: eventId },
    select: { startDateTime: true, endDateTime: true, timezone: true, dailyCheckIn: true, checkInDayStartMinute: true },
  });
}

/** The distinct days that already have a day check-in on the event. */
async function storedDays(tx: Prisma.TransactionClient, eventId: string): Promise<string[]> {
  const rows = await tx.rsvpDayCheckIn.groupBy({ by: ["day"], where: { eventId } });
  return rows.map((row) => checkInDayFromDbDate(row.day)).sort();
}

export type DailyCheckInSetting = { dailyCheckIn: boolean; checkInDayStartMinute: number; backfilled: number };

/**
 * Turns per-day check-in on or off, or changes when a day starts. Needs the
 * EDIT_DETAILS grant (organisation owners and admins have it). Turning it on
 * during an event copies each existing entry check-in to the day it happened
 * (source `enable-backfill`); turning it off is allowed only while nobody has
 * checked in after Day 1, and then removes the Day 1 rows, whose time
 * `RSVP.checkedInAt` already holds.
 */
export async function setDailyCheckInForUser(
  actorUserId: string | null,
  input: unknown,
): Promise<ActionResult<DailyCheckInSetting>> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  if (await isActionRateLimited("action", actorUserId)) return { ok: false, error: "Too many updates. Please try again later." };
  const parsed = dailyCheckInSettingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid check-in setting." };
  const { organisationSlug, eventId, enabled, dayStartMinute } = parsed.data;

  const organisation = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true } });
  const event = organisation ? await prisma.event.findFirst({ where: { id: eventId, organisationId: organisation.id }, select: { id: true } }) : null;
  if (!organisation || !event) return { ok: false, error: "Event not found." };
  if (!(await canAccessEvent({ userId: actorUserId, organisationId: organisation.id, eventId, permission: EventPermission.EDIT_DETAILS }))) {
    return { ok: false, error: NO_PERMISSION };
  }

  let saved: DailyCheckInSetting;
  try {
    saved = await prisma.$transaction(async (tx) => {
      const current = await lockEvent(tx, eventId);
      const startMinute = dayStartMinute ?? current.checkInDayStartMinute;
      const candidate = { ...current, checkInDayStartMinute: startMinute };
      let backfilled = 0;
      if (enabled) {
        const reason = dailyCheckInIneligibility(candidate);
        if (reason) throw new SettingRefusal(reason);
        const allowed = new Set(eventCheckInDays(candidate).map((day) => day.date));
        if ((await storedDays(tx, eventId)).some((day) => !allowed.has(day))) throw new SettingRefusal(DAYS_WOULD_ORPHAN);
        if (!current.dailyCheckIn) {
          const checkedIn = await tx.rSVP.findMany({
            where: { eventId, checkedInAt: { not: null }, dayCheckIns: { none: {} } },
            select: { id: true, checkedInAt: true },
          });
          if (checkedIn.length > 0) {
            await tx.rsvpDayCheckIn.createMany({
              data: checkedIn.map((rsvp) => ({
                eventId,
                rsvpId: rsvp.id,
                day: checkInDayToDbDate(checkInDayForInstant(candidate, rsvp.checkedInAt!).date),
                checkedInAt: rsvp.checkedInAt!,
                source: "enable-backfill",
              })),
              skipDuplicates: true,
            });
          }
          backfilled = checkedIn.length;
        }
      } else if (current.dailyCheckIn) {
        const firstDay = eventCheckInDays(current)[0]!.date;
        if ((await storedDays(tx, eventId)).some((day) => day > firstDay)) throw new SettingRefusal(LATER_DAYS_CHECKED_IN);
        await tx.rsvpDayCheckIn.deleteMany({ where: { eventId } });
      }
      const updated = await tx.event.update({
        where: { id: eventId },
        data: { dailyCheckIn: enabled, checkInDayStartMinute: startMinute },
        select: { dailyCheckIn: true, checkInDayStartMinute: true },
      });
      return { ...updated, backfilled };
    });
  } catch (error) {
    if (error instanceof SettingRefusal) return { ok: false, error: error.message };
    throw error;
  }

  await recordAuditEvent({
    action: "EVENT_DAILY_CHECK_IN_UPDATED",
    actorUserId,
    organisationId: organisation.id,
    targetType: "Event",
    targetId: eventId,
    metadata: { enabled: saved.dailyCheckIn, dayStartMinute: saved.checkInDayStartMinute, backfilled: saved.backfilled },
  });
  return { ok: true, data: saved };
}

/**
 * For updateEvent, inside its transaction after it has locked the Event row:
 * whether new dates or a new time zone still fit the event's existing day
 * check-ins. `turnOff` is true when the event no longer spans several days
 * and nobody has a day check-in, so the setting is switched off with the edit.
 */
export async function eventDayCheckInGuard(
  tx: Prisma.TransactionClient,
  eventId: string,
  next: { startDateTime: Date; endDateTime: Date; timezone: string },
): Promise<{ ok: true; turnOff: boolean } | { ok: false; error: string }> {
  const current = await tx.event.findUnique({ where: { id: eventId }, select: { dailyCheckIn: true, checkInDayStartMinute: true } });
  if (!current?.dailyCheckIn) return { ok: true, turnOff: false };
  const candidate = { ...next, checkInDayStartMinute: current.checkInDayStartMinute };
  const days = await storedDays(tx, eventId);
  const ineligible = dailyCheckInIneligibility(candidate) !== null;
  const allowed = new Set(ineligible ? [] : eventCheckInDays(candidate).map((day) => day.date));
  // A check-in list tied to a day ("Lunch · Day 2") would otherwise point at
  // a day the event no longer has, and its entry rule could never pass.
  const listDays = await tx.checkInList.findMany({ where: { eventId, archived: false, eventDay: { not: null } }, select: { eventDay: true }, distinct: ["eventDay"] });
  if (listDays.some((list) => !allowed.has(checkInDayFromDbDate(list.eventDay!)))) return { ok: false, error: LIST_DAYS_WOULD_ORPHAN };
  if (days.length === 0) return { ok: true, turnOff: ineligible };
  if (ineligible || days.some((day) => !allowed.has(day))) return { ok: false, error: DAYS_WOULD_ORPHAN };
  return { ok: true, turnOff: false };
}
