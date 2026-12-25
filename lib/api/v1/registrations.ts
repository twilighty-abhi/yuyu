import "server-only";

import type { Prisma, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { checkInDayFromDbDate } from "@/lib/checkInDays";
import { encodeCursor, type ApiCursor } from "@/lib/api/v1/pagination";
import {
  registrationFieldsResponseSchema,
  registrationResponseSchema,
  registrationsResponseSchema,
  type RegistrationInclude,
} from "@/lib/api/v1/schemas";
import {
  isChildRegistration,
  registrationAnswers,
  registrationContact,
  registrationDisplayName,
  registrationFieldDto,
} from "@/lib/api/v1/registrationDto";

/*
 * Registrations for the machine API (docs/API.md). Every query starts from
 * an event resolved inside the credential's organisation, and selects only
 * the columns the DTO needs: never the check-in token, the user id, the
 * dedupe key's value, the guardian consent, or the pass and booking behind
 * a group registration. Callers check the scopes before asking for a part
 * (lib/api/v1/registrationDto.ts, REGISTRATION_INCLUDE_SCOPES).
 */

type Parts = { attendance: boolean; contact: boolean; answers: boolean };

function partsFrom(includes: readonly RegistrationInclude[]): Parts {
  return { attendance: includes.includes("attendance"), contact: includes.includes("contact"), answers: includes.includes("answers") };
}

async function findEvent(organisationId: string, eventId: string, answers: boolean) {
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId }, select: { id: true, dailyCheckIn: true } });
  if (!event) return null;
  // The questions, for keying answers; read only when answers were asked for.
  const fields = answers
    ? await prisma.eventRegistrationField.findMany({
        where: { form: { eventId: event.id } },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        select: { id: true, key: true, type: true, options: true },
      })
    : [];
  return { ...event, fields };
}

type ApiEvent = NonNullable<Awaited<ReturnType<typeof findEvent>>>;

function registrationSelect(event: ApiEvent, parts: Parts) {
  return {
    id: true,
    status: true,
    guestName: true,
    attendeeKey: true,
    createdAt: true,
    teamId: true,
    isCrew: true,
    isWalkIn: true,
    guardianRsvpId: true,
    checkedInAt: parts.attendance,
    guestEmail: parts.contact,
    guardianName: parts.contact,
    guardianEmail: parts.contact,
    user: { select: { name: true, email: parts.contact } },
    dayCheckIns: parts.attendance && event.dailyCheckIn ? { select: { day: true, checkedInAt: true }, orderBy: { day: "asc" } } : false,
    answers: parts.answers ? { select: { fieldId: true, valueText: true, valueBool: true, valueNumber: true, valueDate: true } } : false,
  } satisfies Prisma.RSVPSelect;
}

type Row = {
  id: string;
  status: RsvpStatus;
  guestName: string | null;
  attendeeKey: string;
  createdAt: Date;
  teamId: string | null;
  isCrew: boolean;
  isWalkIn: boolean;
  guardianRsvpId: string | null;
  checkedInAt?: Date | null;
  guestEmail?: string | null;
  guardianName?: string | null;
  guardianEmail?: string | null;
  user: { name: string | null; email?: string | null } | null;
  dayCheckIns?: Array<{ day: Date; checkedInAt: Date }>;
  answers?: Array<{ fieldId: string; valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null }>;
};

function registrationDto(event: ApiEvent, parts: Parts, row: Row) {
  const child = isChildRegistration(row.attendeeKey);
  return {
    id: row.id,
    status: row.status,
    displayName: registrationDisplayName(row),
    registeredAt: row.createdAt.toISOString(),
    teamId: row.teamId,
    isCrew: row.isCrew,
    isWalkIn: row.isWalkIn,
    isChild: child,
    guardianRegistrationId: child ? row.guardianRsvpId : null,
    ...(parts.attendance ? { checkedInAt: row.checkedInAt?.toISOString() ?? null } : {}),
    ...(parts.attendance && event.dailyCheckIn
      ? { dayCheckIns: (row.dayCheckIns ?? []).map((entry) => ({ date: checkInDayFromDbDate(entry.day), checkedInAt: entry.checkedInAt.toISOString() })) }
      : {}),
    ...(parts.contact
      ? {
          contact: registrationContact({
            attendeeKey: row.attendeeKey,
            guestEmail: row.guestEmail ?? null,
            guardianName: row.guardianName ?? null,
            guardianEmail: row.guardianEmail ?? null,
            user: row.user ? { email: row.user.email ?? null } : null,
          }),
        }
      : {}),
    ...(parts.answers ? { answers: registrationAnswers(event.fields, row.answers ?? []) } : {}),
  };
}

/** Registrations of an event in every status (or one), newest first; null when the event is not this organisation's. */
export async function listApiRegistrations(
  organisationId: string,
  eventId: string,
  options: { limit: number; cursor: ApiCursor | null; status?: RsvpStatus; includes: readonly RegistrationInclude[] },
) {
  const parts = partsFrom(options.includes);
  const event = await findEvent(organisationId, eventId, parts.answers);
  if (!event) return null;
  const { limit, cursor, status } = options;
  const rows: Row[] = await prisma.rSVP.findMany({
    where: {
      eventId: event.id,
      ...(status ? { status } : {}),
      ...(cursor ? {
        OR: [
          { createdAt: { lt: new Date(cursor.timestamp) } },
          { createdAt: new Date(cursor.timestamp), id: { lt: cursor.id } },
        ],
      } : {}),
    },
    select: registrationSelect(event, parts),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return registrationsResponseSchema.parse({
    data: page.map((row) => registrationDto(event, parts, row)),
    pagination: { nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null },
  });
}

/** One registration of an event; null when either is missing or not this organisation's. */
export async function getApiRegistration(
  organisationId: string,
  eventId: string,
  registrationId: string,
  includes: readonly RegistrationInclude[],
) {
  const parts = partsFrom(includes);
  const event = await findEvent(organisationId, eventId, parts.answers);
  if (!event) return null;
  const row: Row | null = await prisma.rSVP.findFirst({
    where: { id: registrationId, eventId: event.id },
    select: registrationSelect(event, parts),
  });
  return row ? registrationResponseSchema.parse({ data: registrationDto(event, parts, row) }) : null;
}

/** The event's registration questions in form order; an empty list when it has no form. Null when the event is not this organisation's. */
export async function listApiRegistrationFields(organisationId: string, eventId: string) {
  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId },
    select: {
      registrationForm: {
        select: {
          fields: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { key: true, label: true, type: true, required: true, options: true, settings: true, helpText: true },
          },
        },
      },
    },
  });
  if (!event) return null;
  return registrationFieldsResponseSchema.parse({ data: (event.registrationForm?.fields ?? []).map(registrationFieldDto) });
}
