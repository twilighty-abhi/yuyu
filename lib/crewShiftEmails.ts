import "server-only";

import { EventStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { deliveryPreference } from "@/lib/email/preferences";
import { sendCrewShiftChangeEmail, sendCrewShiftScheduleEmail } from "@/lib/email/crewShifts";
import { isActiveStatus, shiftWhen } from "@/lib/crewShifts";

/*
 * Outbox glue for the two volunteer shift emails (docs/VOLUNTEER_SHIFTS.md).
 * Payloads carry ids and the address only: the shifts, the event and the crew
 * ticket link are read when the message is delivered, so an email always
 * shows the shifts as they are then and never stores a bearer link.
 *
 * A message is dropped (not sent, not retried) when there is nothing true to
 * say any more: the crew member or shift is gone, the address changed, the
 * assignment was cancelled, the event was cancelled, or the shift is over.
 * Both kinds are event messages (lib/email/categories.ts): a crew member who
 * opted out of the event's or organisation's emails is dropped too, and
 * everyone else gets the unsubscribe headers and footer
 * (docs/EMAIL_PREFERENCES.md).
 */

export const CREW_SHIFT_SCHEDULE_KIND = "crew-shift-schedule";
export const CREW_SHIFT_CHANGE_KIND = "crew-shift-change";
export const CREW_SHIFT_OUTBOX_KINDS: readonly string[] = [CREW_SHIFT_SCHEDULE_KIND, CREW_SHIFT_CHANGE_KIND];

export const SHIFT_CHANGE_FIELDS = ["title", "role", "place", "time", "description"] as const;
export type ShiftChangeField = (typeof SHIFT_CHANGE_FIELDS)[number];

export type CrewShiftSchedulePayload = { to: string; crewMemberId: string };
export type CrewShiftChangePayload = { to: string; crewMemberId: string; shiftId: string; changes: ShiftChangeField[] };

type OutboxClient = Prisma.TransactionClient | typeof prisma;

const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;
const isAddress = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 254 && value.includes("@");

function record(value: Prisma.JsonValue): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function asCrewShiftSchedulePayload(value: Prisma.JsonValue): CrewShiftSchedulePayload | null {
  const payload = record(value);
  if (!payload || !isAddress(payload.to) || !isId(payload.crewMemberId)) return null;
  return { to: payload.to, crewMemberId: payload.crewMemberId };
}

export function asCrewShiftChangePayload(value: Prisma.JsonValue): CrewShiftChangePayload | null {
  const payload = record(value);
  if (!payload || !isAddress(payload.to) || !isId(payload.crewMemberId) || !isId(payload.shiftId)) return null;
  const changes = payload.changes;
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > SHIFT_CHANGE_FIELDS.length) return null;
  if (!changes.every((change) => (SHIFT_CHANGE_FIELDS as readonly unknown[]).includes(change))) return null;
  return { to: payload.to, crewMemberId: payload.crewMemberId, shiftId: payload.shiftId, changes: changes as ShiftChangeField[] };
}

export async function enqueueCrewShiftSchedules(client: OutboxClient, organisationId: string, payloads: CrewShiftSchedulePayload[]) {
  if (payloads.length === 0) return { count: 0 };
  return client.outboxMessage.createMany({
    data: payloads.map((payload) => ({ kind: CREW_SHIFT_SCHEDULE_KIND, payload: payload as Prisma.InputJsonValue, organisationId })),
  });
}

export async function enqueueCrewShiftChanges(client: OutboxClient, organisationId: string, payloads: CrewShiftChangePayload[]) {
  if (payloads.length === 0) return { count: 0 };
  return client.outboxMessage.createMany({
    data: payloads.map((payload) => ({ kind: CREW_SHIFT_CHANGE_KIND, payload: payload as Prisma.InputJsonValue, organisationId })),
  });
}

const ticketPath = (token: string) => `/ticket/${encodeURIComponent(token)}`;

/**
 * Deliver one crew shift message. "invalid" means the payload is malformed
 * (the worker fails it permanently); "dropped" means it should be deleted
 * without sending.
 */
export async function deliverCrewShiftEmail(
  kind: string,
  value: Prisma.JsonValue,
  options: { messageId: string; organisationId: string | null; now?: Date },
): Promise<"sent" | "dropped" | "invalid"> {
  const now = options.now ?? new Date();
  if (kind === CREW_SHIFT_SCHEDULE_KIND) {
    const payload = asCrewShiftSchedulePayload(value);
    if (!payload) return "invalid";
    const member = await prisma.eventCrewMember.findUnique({
      where: { id: payload.crewMemberId },
      select: {
        name: true,
        email: true,
        rsvp: { select: { checkInToken: true } },
        event: { select: { id: true, title: true, timezone: true, status: true, organisationId: true } },
        shiftAssignments: {
          where: { status: { not: "CANCELLED" }, shift: { endsAt: { gt: now } } },
          orderBy: [{ shift: { startsAt: "asc" } }, { shift: { id: "asc" } }],
          take: 100,
          select: { shift: { select: { title: true, role: true, place: true, startsAt: true, endsAt: true } } },
        },
      },
    });
    if (!member || member.email !== payload.to || member.event.status === EventStatus.CANCELLED) return "dropped";
    if (options.organisationId && member.event.organisationId !== options.organisationId) return "dropped";
    if (member.shiftAssignments.length === 0) return "dropped";
    const preference = await deliveryPreference({ kind, to: payload.to, organisationId: member.event.organisationId, eventId: member.event.id });
    if (preference.optedOut) return "dropped";
    await sendCrewShiftScheduleEmail({
      to: payload.to,
      eventTitle: member.event.title,
      recipientName: member.name,
      ticketPath: ticketPath(member.rsvp.checkInToken),
      shifts: member.shiftAssignments.map(({ shift }) => ({ title: shift.title, role: shift.role, place: shift.place, when: shiftWhen(shift.startsAt, shift.endsAt, member.event.timezone, now) })),
      messageId: options.messageId,
      organisationId: options.organisationId,
      unsubscribe: preference.unsubscribe,
    });
    return "sent";
  }
  if (kind === CREW_SHIFT_CHANGE_KIND) {
    const payload = asCrewShiftChangePayload(value);
    if (!payload) return "invalid";
    const assignment = await prisma.crewShiftAssignment.findUnique({
      where: { shiftId_crewMemberId: { shiftId: payload.shiftId, crewMemberId: payload.crewMemberId } },
      select: {
        status: true,
        shift: { select: { title: true, role: true, place: true, startsAt: true, endsAt: true } },
        crewMember: {
          select: {
            name: true,
            email: true,
            rsvp: { select: { checkInToken: true } },
            event: { select: { id: true, title: true, timezone: true, status: true, organisationId: true } },
          },
        },
      },
    });
    if (!assignment || !isActiveStatus(assignment.status)) return "dropped";
    const { crewMember, shift } = assignment;
    if (crewMember.email !== payload.to || crewMember.event.status === EventStatus.CANCELLED || shift.endsAt <= now) return "dropped";
    if (options.organisationId && crewMember.event.organisationId !== options.organisationId) return "dropped";
    const preference = await deliveryPreference({ kind, to: payload.to, organisationId: crewMember.event.organisationId, eventId: crewMember.event.id });
    if (preference.optedOut) return "dropped";
    await sendCrewShiftChangeEmail({
      to: payload.to,
      eventTitle: crewMember.event.title,
      recipientName: crewMember.name,
      ticketPath: ticketPath(crewMember.rsvp.checkInToken),
      shift: { title: shift.title, role: shift.role, place: shift.place, when: shiftWhen(shift.startsAt, shift.endsAt, crewMember.event.timezone, now) },
      changes: payload.changes,
      messageId: options.messageId,
      organisationId: options.organisationId,
      unsubscribe: preference.unsubscribe,
    });
    return "sent";
  }
  return "invalid";
}
