import "server-only";
import { EventGroupRole, EventStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { checkInDayFromDbDate } from "@/lib/checkInDays";
import { isNotAtMainEntryToday } from "@/lib/mainEntryNoteRules";

/*
 * Loads what the "Not checked in at main entry today" note needs
 * (docs/EVENT_GROUPS.md, "Main-entry note") for one pass scanned at one
 * activity. Callers pass the event they have already authorised (desk,
 * mobile API) or unlocked (PIN station). Every read is scoped to that
 * event's organisation and group and to this one pass, and the answer is a
 * single boolean: the station learns nothing else about other events.
 *
 * Ordinary events, main-entry events and registrations without a pass return
 * false without touching the database, so they cost nothing extra.
 */

export type MainEntryNoteEvent = {
  organisationId: string;
  eventGroupId: string | null;
  groupRole: EventGroupRole | null;
};

/** Main entries that could run today: a margin of two days covers every time zone and day-start time. */
const WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export async function notAtMainEntryToday(event: MainEntryNoteEvent, passId: string | null | undefined, now: Date = new Date()): Promise<boolean> {
  if (!passId || !event.eventGroupId || event.groupRole !== EventGroupRole.ACTIVITY) return false;
  const group = await prisma.eventGroup.findFirst({
    where: { id: event.eventGroupId, organisationId: event.organisationId },
    select: {
      timezone: true,
      events: {
        where: {
          organisationId: event.organisationId,
          groupRole: EventGroupRole.MAIN_ENTRY,
          status: EventStatus.PUBLISHED,
          startDateTime: { lte: new Date(now.getTime() + WINDOW_MS) },
          endDateTime: { gte: new Date(now.getTime() - WINDOW_MS) },
        },
        select: {
          startDateTime: true,
          endDateTime: true,
          timezone: true,
          dailyCheckIn: true,
          checkInDayStartMinute: true,
          rsvps: { where: { passId }, select: { checkedInAt: true, dayCheckIns: { select: { day: true } } } },
        },
      },
    },
  });
  if (!group || group.events.length === 0) return false;
  return isNotAtMainEntryToday(
    group.events.map((main) => {
      const rsvp = main.rsvps[0];
      return { ...main, rsvp: rsvp ? { checkedInAt: rsvp.checkedInAt, dayCheckIns: rsvp.dayCheckIns.map((row) => checkInDayFromDbDate(row.day)) } : null };
    }),
    group.timezone,
    now,
  );
}

/** `{ notAtMainEntryToday: true }` when the note applies, otherwise nothing, so other payloads stay unchanged. */
export async function mainEntryNoteFields(event: MainEntryNoteEvent, passId: string | null | undefined, now?: Date): Promise<{ notAtMainEntryToday?: true }> {
  return (await notAtMainEntryToday(event, passId, now)) ? { notAtMainEntryToday: true } : {};
}
