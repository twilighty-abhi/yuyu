import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import type { GroupResult, OrganiserGroupContext } from "@/lib/core/eventGroups";

/**
 * Removing personal details from an event group after it has ended
 * (docs/EVENT_GROUPS.md#removing-personal-details). Owners and admins only;
 * the caller checks the role, and every query here is scoped by the
 * caller's organisation, so another tenant's group is "not found".
 *
 * What goes: each pass's minor flag, guardian name and guardian phone; each
 * booking's guardian consent time and wording version; and every answer to
 * the group's questions. What stays: bookings, passes and names,
 * registrations, check-ins (including per-day and list check-ins) and their
 * history, so attendance counts and reports are unchanged.
 */

const NOT_FOUND = "Event group not found.";
export const GROUP_NOT_ENDED = "You can remove personal details once the group and all its events have ended.";

/** What is still stored, for the organiser screen. */
export type GroupPersonalDataStatus = {
  /** The later of the group's end and its last event's end. */
  endsAt: string;
  ended: boolean;
  removedAt: string | null;
  /** Passes with a minor flag or guardian details. */
  guardianDetails: number;
  /** Bookings with a guardian consent record. */
  consents: number;
  /** Answers to group questions. */
  answers: number;
};

export type RemovedPersonalData = { guardianDetails: number; consents: number; answers: number; removedAt: string };

class Refusal extends Error {}

/** When the group counts as over: its own end, or its last event's end if that is later. */
async function groupEnd(client: Prisma.TransactionClient | typeof prisma, organisationId: string, groupId: string) {
  const group = await client.eventGroup.findFirst({
    where: { id: groupId, organisationId },
    select: { endDateTime: true, personalDataRemovedAt: true },
  });
  if (!group) return null;
  const lastEvent = await client.event.aggregate({ where: { eventGroupId: groupId, organisationId }, _max: { endDateTime: true } });
  const eventEnd = lastEvent._max.endDateTime;
  const endsAt = eventEnd && eventEnd > group.endDateTime ? eventEnd : group.endDateTime;
  return { endsAt, removedAt: group.personalDataRemovedAt };
}

const guardianWhere = (groupId: string): Prisma.PassWhereInput => ({
  eventGroupId: groupId,
  OR: [{ isMinor: true }, { guardianName: { not: null } }, { guardianPhone: { not: null } }, { age: { not: null } }],
});
const consentWhere = (groupId: string): Prisma.PassBookingWhereInput => ({
  eventGroupId: groupId,
  OR: [{ guardianConsentAt: { not: null } }, { consentTextVersion: { not: null } }],
});

export async function getGroupPersonalDataStatus(organisationId: string, groupId: string, now: Date = new Date()): Promise<GroupPersonalDataStatus | null> {
  const end = await groupEnd(prisma, organisationId, groupId);
  if (!end) return null;
  const [guardianDetails, consents, answers] = await Promise.all([
    prisma.pass.count({ where: guardianWhere(groupId) }),
    prisma.passBooking.count({ where: consentWhere(groupId) }),
    prisma.passAnswer.count({ where: { booking: { eventGroupId: groupId } } }),
  ]);
  return {
    endsAt: end.endsAt.toISOString(),
    ended: end.endsAt.getTime() <= now.getTime(),
    removedAt: end.removedAt?.toISOString() ?? null,
    guardianDetails,
    consents,
    answers,
  };
}

/**
 * Remove guardian details, minor flags, consent records and question answers
 * for every booking in the group. Refused until the group and all its events
 * have ended. Idempotent: running it again removes nothing more and says so.
 * The group row is locked FOR UPDATE, which waits for (and then blocks) any
 * booking in flight, since bookings hold it FOR SHARE.
 */
export async function removeGroupPersonalData(ctx: OrganiserGroupContext, groupId: string, now: Date = new Date()): Promise<GroupResult<RemovedPersonalData>> {
  let result: RemovedPersonalData;
  try {
    result = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "EventGroup" WHERE "id" = ${groupId} AND "organisationId" = ${ctx.organisationId} FOR UPDATE
      `;
      if (locked.length === 0) throw new Refusal(NOT_FOUND);
      // Group first, then its events in id order (docs/EVENT_GROUPS.md,
      // "Locking"): an end-date change (updateEvent holds the Event row FOR
      // UPDATE) either commits before this check or waits until we are done.
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "eventGroupId" = ${groupId} ORDER BY "id" FOR SHARE`;
      const end = await groupEnd(tx, ctx.organisationId, groupId);
      if (!end) throw new Refusal(NOT_FOUND);
      if (end.endsAt.getTime() > now.getTime()) throw new Refusal(GROUP_NOT_ENDED);

      const guardian = await tx.pass.updateMany({ where: guardianWhere(groupId), data: { isMinor: false, guardianName: null, guardianPhone: null, age: null } });
      const consent = await tx.passBooking.updateMany({ where: consentWhere(groupId), data: { guardianConsentAt: null, consentTextVersion: null } });
      const answers = await tx.passAnswer.deleteMany({ where: { booking: { eventGroupId: groupId } } });
      // Mark every booking, so exports say "removed" rather than showing blanks as if never asked.
      await tx.passBooking.updateMany({ where: { eventGroupId: groupId, dataRemovedAt: null }, data: { dataRemovedAt: now } });
      const changed = guardian.count + consent.count + answers.count > 0;
      const removedAt = changed || !end.removedAt ? now : end.removedAt;
      if (changed || !end.removedAt) await tx.eventGroup.update({ where: { id: groupId }, data: { personalDataRemovedAt: removedAt } });
      return { guardianDetails: guardian.count, consents: consent.count, answers: answers.count, removedAt: removedAt.toISOString() };
    });
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, error: error.message };
    throw error;
  }
  // Counts only: never names, phone numbers or answers.
  await recordAuditEvent({
    action: "EVENT_GROUP_PERSONAL_DATA_REMOVED",
    actorUserId: ctx.actorUserId,
    organisationId: ctx.organisationId,
    targetType: "EventGroup",
    targetId: groupId,
    metadata: { guardianDetails: result.guardianDetails, consents: result.consents, answers: result.answers },
  });
  return { ok: true, data: result };
}
