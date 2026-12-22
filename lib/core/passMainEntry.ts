import "server-only";
import { EventGroupRole, RsvpStatus, type Prisma } from "@prisma/client";
import { zonedDatetimeLocalValue } from "@/lib/timeZone";

/*
 * "Activities need main entry" (docs/EVENT_GROUPS.md) for changes to a
 * pass's registrations. Adding events from the manage link and cancelling a
 * pass registration (manage link or the ordinary ticket cancel) both lock
 * the Pass row with lockPassTx before reading what the pass holds, and check
 * and write in that one transaction, so neither can leave an activity with
 * no main entry on its day.
 */

/** The group date (in the group's time zone) an event starts on, as YYYY-MM-DD. */
export function groupDateOf(startDateTime: Date | string, groupTimeZone: string): string {
  return zonedDatetimeLocalValue(new Date(startDateTime), groupTimeZone).slice(0, 10);
}

/**
 * Serialises changes to one pass's registrations. NO KEY UPDATE conflicts
 * with itself but not with the key-share lock a new registration's foreign
 * key takes, so a door walk-in for the same pass never waits on it.
 */
export async function lockPassTx(tx: Prisma.TransactionClient, passId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Pass" WHERE "id" = ${passId} FOR NO KEY UPDATE`;
}

export function cancelActivitiesFirstMessage(activityTitle: string): string {
  return `Cancel “${activityTitle}” first: activities need a main-entry event on the same day.`;
}

/**
 * The title of an activity this pass would hold on the cancelled main entry's
 * day with no other main entry left that day, or null. Any held registration
 * (confirmed or waitlisted) counts.
 */
export async function activityLeftWithoutMainEntry(
  client: Prisma.TransactionClient,
  passId: string,
  cancelledEventId: string,
  mainEntryStart: Date,
  groupTimeZone: string,
): Promise<string | null> {
  const day = groupDateOf(mainEntryStart, groupTimeZone);
  const held = await client.rSVP.findMany({
    where: { passId, eventId: { not: cancelledEventId }, status: { not: RsvpStatus.REJECTED } },
    select: { event: { select: { title: true, groupRole: true, startDateTime: true } } },
  });
  const sameDay = held.flatMap((row) => (row.event && groupDateOf(row.event.startDateTime, groupTimeZone) === day ? [row.event] : []));
  if (sameDay.some((event) => event.groupRole === EventGroupRole.MAIN_ENTRY)) return null;
  return sameDay.find((event) => event.groupRole === EventGroupRole.ACTIVITY)?.title ?? null;
}

/**
 * For a cancellation of a pass registration, inside the cancel transaction
 * (after the Event row lock): locks the pass and returns the activity that
 * cancelling this main entry would leave without one, or null when the
 * cancel may go ahead.
 */
export async function mainEntryCancelBlockTx(tx: Prisma.TransactionClient, rsvp: { passId: string; eventId: string }): Promise<string | null> {
  await lockPassTx(tx, rsvp.passId);
  const [pass, event] = await Promise.all([
    tx.pass.findUnique({ where: { id: rsvp.passId }, select: { eventGroup: { select: { activitiesNeedMainEntry: true, timezone: true } } } }),
    tx.event.findUnique({ where: { id: rsvp.eventId }, select: { groupRole: true, startDateTime: true } }),
  ]);
  if (!pass?.eventGroup.activitiesNeedMainEntry || event?.groupRole !== EventGroupRole.MAIN_ENTRY) return null;
  return activityLeftWithoutMainEntry(tx, rsvp.passId, rsvp.eventId, event.startDateTime, pass.eventGroup.timezone);
}
