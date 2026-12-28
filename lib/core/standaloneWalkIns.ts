import "server-only";

import { EventStatus, Prisma, RsvpStatus } from "@prisma/client";
import type { CheckInDayDate } from "@/lib/checkInDays";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { takesCapacity } from "@/lib/teamUnits";
import { commitCheckInProjectionTx, CHECK_IN_SETTINGS_CHANGED, type CheckInSource } from "@/lib/checkInMutations";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { enqueueRsvpConfirmation } from "@/lib/outbox";
import { findPersonRegistrationTx, validateAndNormalizeAnswers } from "@/lib/rsvpCore";
import { deskManagesRegistrations } from "@/lib/core/walkInEntry";
import { asksAtDoor, doorRegistrationState, doorRegistrationWindow, takesStandaloneWalkIns, walkInFullMessage, walkInRoom } from "@/lib/walkInRules";
import { hashDoorKey, isDoorKeyShape, walkInAttendeeKey } from "@/lib/doorRegistrationKey";
import { submittedAnswersSchema, toFieldDefinition } from "@/lib/registrationFields";
import { CAPACITY_TRANSACTION_OPTIONS, isTransactionBusyError, REGISTRATION_BUSY_MESSAGE } from "@/lib/transactionBusy";
import { checkRateLimitById, rateLimitSubject, recordDoorRegistration } from "@/lib/rateLimit";
import { reportOpsAlert } from "@/lib/opsAlerts";

/**
 * On-the-spot registration for individual events outside an event group
 * (docs/FEATURES.md, "On-the-spot registration"; roadmap 5.1).
 *
 * - **Add walk-in** at the desk, the PIN door station (with
 *   `stationCanAdmitWalkIns`) and the mobile app: a name, an optional email
 *   and the questions marked **Ask at the door**. Under the `Event` row lock
 *   the event is re-read and the confirmed places counted; the person is
 *   registered (`RSVP.isWalkIn`), confirmed and checked in in the same
 *   transaction, and sent their ticket when an email was given. A full event
 *   takes them only with an override (desk: registration managers; station:
 *   `stationCanOverrideCapacity`), recorded in the audit log.
 * - **Door registration link**: a guest who opened the event's door QR
 *   registers on their phone from a set time before the start until the end,
 *   also after online registration closed, while there is a free place. They
 *   are confirmed but not checked in (`RSVP.registeredAtDoor`), and show the
 *   ticket at the desk.
 *
 * Walk-ins use any free place up to the capacity, also places held for the
 * door, exactly like pass walk-ins in an event group. Team events, children
 * and offline walk-ins are not part of this.
 *
 * Ticket tokens and the door key are bearer secrets: never log, audit or put
 * them in errors.
 */

export const walkInEventSelect = {
  id: true,
  organisationId: true,
  title: true,
  slug: true,
  eventGroupId: true,
  registrationMode: true,
  entryMode: true,
  capacity: true,
  status: true,
  startDateTime: true,
  endDateTime: true,
  stationCanAdmitWalkIns: true,
  stationCanOverrideCapacity: true,
} satisfies Prisma.EventSelect;

export type StandaloneWalkInEvent = Prisma.EventGetPayload<{ select: typeof walkInEventSelect }>;

/** The person typed at the desk or on the door form. */
export const walkInPersonSchema = z
  .object({
    name: z.string().trim().min(1, "Enter a name.").max(200, "Keep the name to 200 characters."),
    /** Optional: with an email the person is also sent their ticket. */
    email: z
      .string()
      .trim()
      .max(254)
      .transform((value) => value.toLowerCase())
      .pipe(z.union([z.literal(""), z.string().email("Enter a valid email, or leave it empty.")]))
      .optional(),
    answers: submittedAnswersSchema
      .optional()
      .default({}),
  })
  .strict();

export type WalkInPerson = z.infer<typeof walkInPersonSchema>;

export type WalkInActor = { kind: "desk"; userId: string } | { kind: "station" };

export type StandaloneWalkInOutcome =
  /** Registered, confirmed and checked in. `emailed`: the ticket was queued to the given email. */
  | { state: "added"; rsvpId: string; checkedInAt: Date; overridden: boolean; placesTaken: number; capacity: number | null; emailed: boolean }
  /** The email already holds a registration here: nothing was created. Check them in instead. */
  | { state: "already-registered"; rsvpId: string; status: RsvpStatus }
  /** No room, and no override (or not allowed to): nothing was created. */
  | { state: "full"; placesTaken: number; capacity: number | null }
  /** This event (or this station) doesn't take walk-ins at the desk. */
  | { state: "not-allowed" }
  /** The event is not published (draft or cancelled). */
  | { state: "closed" }
  /** An answer to an Ask at the door question is missing or invalid. */
  | { state: "invalid"; error: string }
  /** The per-day check-in settings changed mid-request; nothing was written. */
  | { state: "settings-changed" }
  /** The transaction could not get a turn in time (a rush at the door); nothing was written, a retry is safe. */
  | { state: "busy" };

class RollBack extends Error {
  constructor(readonly outcome: StandaloneWalkInOutcome) {
    super("walk-in rolled back");
  }
}

export const WALK_IN_NOT_TAKEN = "This event doesn't take walk-ins at the door.";
export const WALK_IN_EVENT_CLOSED = "This event isn't open, so nobody can be added at the door.";
export const WALK_IN_ALREADY_REGISTERED = "This email is already registered for this event. Search for them to check them in.";

/** The event's Ask at the door questions in form order, as stored (for validation) and as the form shows them. */
async function doorQuestionsTx(client: Prisma.TransactionClient | typeof prisma, eventId: string) {
  const form = await client.eventRegistrationForm.findUnique({ where: { eventId }, select: { fields: { orderBy: { sortOrder: "asc" } } } });
  return (form?.fields ?? []).filter(asksAtDoor);
}

/** The questions the desk, station and app show on the Add walk-in form (public shape, no ids). */
export async function loadDoorQuestions(eventId: string) {
  return (await doorQuestionsTx(prisma, eventId)).map(toFieldDefinition);
}

/** The stored Ask at the door questions, for the mobile DTO (which carries field ids). */
export function loadDoorQuestionRows(eventId: string) {
  return doorQuestionsTx(prisma, eventId);
}

function validateDoorAnswers(fields: Awaited<ReturnType<typeof doorQuestionsTx>>, answers: Record<string, unknown>) {
  return validateAndNormalizeAnswers({
    fields: fields.map((field) => ({ id: field.id, key: field.key, label: field.label, type: field.type, required: field.required, options: field.options, settings: field.settings })),
    answers,
  });
}

function countConfirmedPlaces(client: Prisma.TransactionClient | typeof prisma, eventId: string) {
  return client.rSVP.count({ where: { eventId, status: RsvpStatus.CONFIRMED, ...takesCapacity } });
}

function actorMayAdd(event: StandaloneWalkInEvent, actor: WalkInActor): boolean {
  if (!takesStandaloneWalkIns(event)) return false;
  return actor.kind === "desk" || event.stationCanAdmitWalkIns;
}

/** May add past capacity: desk registration managers, or a station with its override switch. */
async function actorMayOverride(client: Prisma.TransactionClient | typeof prisma, event: StandaloneWalkInEvent, actor: WalkInActor): Promise<boolean> {
  if (!actorMayAdd(event, actor)) return false;
  if (actor.kind === "station") return event.stationCanOverrideCapacity;
  return deskManagesRegistrations(client, event, actor.userId);
}

export type WalkInForm = {
  questions: ReturnType<typeof toFieldDefinition>[];
  placesTaken: number;
  capacity: number | null;
  full: boolean;
  /** Whether this desk user, station or app user may add someone although the event is full. */
  canOverride: boolean;
};

/** What the Add walk-in form needs. Null when this actor can't add walk-ins here. Advisory: adding decides again under the lock. */
export async function loadWalkInForm(event: StandaloneWalkInEvent, actor: WalkInActor): Promise<WalkInForm | null> {
  if (!actorMayAdd(event, actor) || event.status !== EventStatus.PUBLISHED) return null;
  const [questions, placesTaken, canOverride] = await Promise.all([loadDoorQuestions(event.id), countConfirmedPlaces(prisma, event.id), actorMayOverride(prisma, event, actor)]);
  return { questions, placesTaken, capacity: event.capacity, full: !walkInRoom(event, placesTaken), canOverride };
}

/**
 * Adds a walk-in at the door and checks them in, in one transaction under
 * the Event row lock. `day` is the per-day check-in day for events that use
 * it (the desk's chosen day or the station's today), otherwise null.
 */
export async function addStandaloneWalkIn(
  eventId: string,
  actor: WalkInActor,
  person: WalkInPerson,
  opts: { overrideCapacity: boolean; day: CheckInDayDate | null; source: Extract<CheckInSource, "online" | "venue-station" | "mobile-manual">; now?: Date },
): Promise<StandaloneWalkInOutcome> {
  const now = opts.now ?? new Date();
  const actorUserId = actor.kind === "desk" ? actor.userId : null;
  const email = person.email ? person.email : null;
  let committed: { outcome: StandaloneWalkInOutcome; afterCommit: () => void };
  try {
    committed = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
      await setRsvpChangeReason(tx, "walk-in");
      const event = await tx.event.findUnique({ where: { id: eventId }, select: walkInEventSelect });
      const nothing = (outcome: StandaloneWalkInOutcome) => ({ outcome, afterCommit: () => {} });
      if (!event || !actorMayAdd(event, actor)) return nothing({ state: "not-allowed" });
      if (event.status !== EventStatus.PUBLISHED) return nothing({ state: "closed" });
      const fields = await doorQuestionsTx(tx, event.id);
      const validated = validateDoorAnswers(fields, person.answers);
      if ("error" in validated) return nothing({ state: "invalid", error: validated.error });
      if (email) {
        const existing = await findPersonRegistrationTx(tx, { eventId: event.id }, { email, userId: null });
        if (existing) return nothing({ state: "already-registered", rsvpId: existing.id, status: existing.status });
      }
      const taken = await countConfirmedPlaces(tx, event.id);
      let overridden = false;
      if (!walkInRoom(event, taken)) {
        if (!opts.overrideCapacity || !(await actorMayOverride(tx, event, actor))) return nothing({ state: "full", placesTaken: taken, capacity: event.capacity });
        overridden = true;
      }
      const created = await tx.rSVP.create({
        data: {
          eventId: event.id,
          userId: null,
          guestEmail: email,
          guestName: person.name,
          attendeeKey: email ? `guest:${email}` : walkInAttendeeKey(),
          status: RsvpStatus.CONFIRMED,
          isWalkIn: true,
        },
        select: { id: true, checkInToken: true },
      });
      if (validated.rows.length > 0) {
        await tx.rsvpAnswer.createMany({ data: validated.rows.map((row) => ({ rsvpId: created.id, fieldId: row.fieldId, valueText: row.valueText ?? null, valueBool: row.valueBool ?? null, valueNumber: row.valueNumber ?? null, valueDate: row.valueDate ?? null })) });
      }
      if (overridden) {
        await recordAuditEvent({
          client: tx,
          action: "EVENT_WALK_IN_CAPACITY_OVERRIDE",
          actorUserId,
          organisationId: event.organisationId,
          targetType: "RSVP",
          targetId: created.id,
          metadata: { eventId: event.id, placesTaken: taken, capacity: event.capacity, viaStation: actor.kind === "station", promotedFromWaitlist: false },
        });
      }
      const checkIn = await commitCheckInProjectionTx(tx, { rsvpId: created.id, actorUserId, source: opts.source, checkedInAt: now, force: false, day: opts.day });
      const result = checkIn.result;
      // Never leave a new walk-in registration without its check-in.
      if (result.state === "settings-changed") throw new RollBack({ state: "settings-changed" });
      if (result.state !== "checked-in" && result.state !== "already-checked-in") throw new RollBack({ state: "not-allowed" });
      if (email) await enqueueRsvpConfirmation(tx, { to: email, eventTitle: event.title, status: RsvpStatus.CONFIRMED, checkInToken: created.checkInToken });
      const placesTaken = await countConfirmedPlaces(tx, event.id);
      return {
        outcome: { state: "added", rsvpId: created.id, checkedInAt: result.checkedInAt, overridden, placesTaken, capacity: event.capacity, emailed: Boolean(email) },
        afterCommit: () => {
          emitWebhookEvent({ type: "registration.created", rsvpId: created.id });
          checkIn.afterCommit();
        },
      };
    }, CAPACITY_TRANSACTION_OPTIONS);
  } catch (error) {
    if (error instanceof RollBack) return error.outcome;
    if (isTransactionBusyError(error)) return { state: "busy" };
    // The email's unique key can only be met if the Event lock were bypassed; answer like a duplicate.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { state: "not-allowed" };
    throw error;
  }
  committed.afterCommit();
  return committed.outcome;
}

/** The message a surface shows for an outcome other than "added". */
export function walkInRefusalMessage(outcome: Exclude<StandaloneWalkInOutcome, { state: "added" }>): { error: string; code?: "CAPACITY_FULL" | "ALREADY_REGISTERED" } {
  switch (outcome.state) {
    case "full":
      return { error: walkInFullMessage(outcome.placesTaken, outcome.capacity), code: "CAPACITY_FULL" };
    case "already-registered":
      return { error: WALK_IN_ALREADY_REGISTERED, code: "ALREADY_REGISTERED" };
    case "closed":
      return { error: WALK_IN_EVENT_CLOSED };
    case "invalid":
      return { error: outcome.error };
    case "settings-changed":
      return { error: CHECK_IN_SETTINGS_CHANGED };
    case "not-allowed":
      return { error: WALK_IN_NOT_TAKEN };
    case "busy":
      return { error: REGISTRATION_BUSY_MESSAGE };
  }
}

/* ---------- Door registration link (public) ---------- */

export const doorRegistrationInputSchema = z
  .object({
    orgSlug: z.string().trim().min(1).max(128),
    eventSlug: z.string().trim().min(1).max(160),
    key: z.string().trim().max(64),
    name: walkInPersonSchema.shape.name,
    email: walkInPersonSchema.shape.email,
    answers: walkInPersonSchema.shape.answers,
  })
  .strict();

const doorEventSelect = {
  ...walkInEventSelect,
  timezone: true,
  privacyType: true,
  page: { select: { isPublished: true } },
  organisation: { select: { slug: true, name: true, logoUrl: true } },
  doorRegistration: { select: { keyHash: true, opensMinutesBefore: true } },
} satisfies Prisma.EventSelect;

type DoorEvent = Prisma.EventGetPayload<{ select: typeof doorEventSelect }>;

/**
 * The event behind a door key, or null: an unknown or malformed key, a key
 * of another event or organisation, a link turned off or replaced. Every one
 * of those gets the same answer.
 */
async function findDoorEvent(client: Prisma.TransactionClient | typeof prisma, orgSlug: string, eventSlug: string, key: string): Promise<DoorEvent | null> {
  if (!isDoorKeyShape(key)) return null;
  const row = await client.eventDoorRegistration.findUnique({ where: { keyHash: hashDoorKey(key) }, select: { eventId: true } });
  if (!row) return null;
  const event = await client.event.findUnique({ where: { id: row.eventId }, select: doorEventSelect });
  if (!event || event.slug !== eventSlug || event.organisation.slug !== orgSlug || !event.doorRegistration) return null;
  return event;
}

/** Whether the door form may take registrations now (the window is checked separately). */
function doorEventLive(event: DoorEvent): boolean {
  return event.status === EventStatus.PUBLISHED && event.page?.isPublished === true && takesStandaloneWalkIns(event);
}

export type DoorPageState =
  | { state: "unknown" }
  | { state: "not-yet" | "ended" | "open" | "full"; event: { title: string; organisationName: string; organisationLogoUrl: string | null; startDateTime: Date; endDateTime: Date; timezone: string }; opensAt: Date; questions: ReturnType<typeof toFieldDefinition>[] };

/** The door page: the event, the window and the Ask at the door questions, or "unknown". */
export async function resolveDoorPage(orgSlug: string, eventSlug: string, key: string, now: Date = new Date()): Promise<DoorPageState> {
  const event = await findDoorEvent(prisma, orgSlug, eventSlug, key);
  if (!event || !doorEventLive(event)) return { state: "unknown" };
  const window = doorRegistrationWindow(event, event.doorRegistration!.opensMinutesBefore);
  const timing = doorRegistrationState(event, event.doorRegistration!.opensMinutesBefore, now);
  const shown = { title: event.title, organisationName: event.organisation.name, organisationLogoUrl: event.organisation.logoUrl, startDateTime: event.startDateTime, endDateTime: event.endDateTime, timezone: event.timezone };
  if (timing !== "open") return { state: timing, event: shown, opensAt: window.opensAt, questions: [] };
  const [questions, taken] = await Promise.all([loadDoorQuestions(event.id), countConfirmedPlaces(prisma, event.id)]);
  return { state: walkInRoom(event, taken) ? "open" : "full", event: shown, opensAt: window.opensAt, questions };
}

export type DoorRegistrationOutcome =
  /** No email was given: the new ticket is shown on the guest's screen. */
  | { state: "registered"; ticketToken: string; rsvpId: string }
  /**
   * An email was given: the ticket goes only to that address, whatever the
   * address is (new, already registered here, or an account's). The answer
   * is the same in every case, so it says nothing about the address.
   */
  | { state: "emailed" }
  | { state: "unknown" }
  | { state: "not-yet"; opensAt: Date }
  | { state: "ended" }
  | { state: "full" }
  | { state: "invalid"; error: string }
  /** The transaction could not get a turn in time; nothing was written, a retry is safe. */
  | { state: "busy" };

export const DOOR_LINK_UNKNOWN = "This door registration link isn't working. Ask at the desk.";
export const DOOR_FULL = "Sorry, the event is full. Ask at the desk.";
export const DOOR_ENDED = "This event has ended.";

/**
 * A guest registers through the door link. Under the Event row lock it
 * re-checks the key (a replaced or turned-off link stops at once), that the
 * event is live and takes walk-ins, the window, and the places, then creates
 * a confirmed walk-in registration (`registeredAtDoor`), not checked in.
 * Online registration being closed doesn't matter.
 *
 * Anyone at the venue can open the door link, so the answer must never tell
 * them anything about an email address. Without an email, the new ticket is
 * shown on the guest's screen. With an email, the ticket is only ever
 * emailed and the answer is always "emailed": a new address (also one that
 * belongs to an account, like a desk walk-in) gets a new registration; an
 * address that already holds a registration here gets nothing new and is
 * sent its existing ticket (nothing for a declined registration, at most one
 * resend per address and event every 15 minutes), like the public guest
 * form. Places are checked before the address, so "full" says nothing
 * about it either.
 */
export async function registerAtDoor(
  input: z.infer<typeof doorRegistrationInputSchema>,
  now: Date = new Date(),
  /** Set to whether a ticket email was queued, for the caller's per-mailbox limit only; never part of the answer. */
  emailReport?: { queuedEmail: boolean },
): Promise<DoorRegistrationOutcome> {
  const located = await findDoorEvent(prisma, input.orgSlug, input.eventSlug, input.key);
  if (!located) return { state: "unknown" };
  const email = input.email ? input.email : null;
  let committed: { outcome: DoorRegistrationOutcome; rsvpId: string | null; queuedEmail?: boolean };
  const emailed: DoorRegistrationOutcome = { state: "emailed" };
  try {
    committed = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${located.id} FOR UPDATE`;
      await setRsvpChangeReason(tx, "walk-in");
      const event = await findDoorEvent(tx, input.orgSlug, input.eventSlug, input.key);
      const nothing = (outcome: DoorRegistrationOutcome) => ({ outcome, rsvpId: null });
      if (!event || event.id !== located.id || !doorEventLive(event)) return nothing({ state: "unknown" });
      const timing = doorRegistrationState(event, event.doorRegistration!.opensMinutesBefore, now);
      if (timing === "not-yet") return nothing({ state: "not-yet", opensAt: doorRegistrationWindow(event, event.doorRegistration!.opensMinutesBefore).opensAt });
      if (timing === "ended") return nothing({ state: "ended" });
      const validated = validateDoorAnswers(await doorQuestionsTx(tx, event.id), input.answers);
      if ("error" in validated) return nothing({ state: "invalid", error: validated.error });
      if (!walkInRoom(event, await countConfirmedPlaces(tx, event.id))) return nothing({ state: "full" });
      if (email) {
        const existing = await findPersonRegistrationTx(tx, { eventId: event.id }, { email, userId: null });
        if (existing) {
          // Repeating the form is no mailer: one resend per address and event every 15 minutes, same answer either way.
          if (existing.status !== RsvpStatus.REJECTED && (await checkRateLimitById("registrationNotice", `${event.id}:${rateLimitSubject(email)}`))) {
            await enqueueRsvpConfirmation(tx, { to: email, eventTitle: event.title, status: existing.status, checkInToken: existing.checkInToken });
            return { ...nothing(emailed), queuedEmail: true };
          }
          return nothing(emailed);
        }
      }
      const created = await tx.rSVP.create({
        data: {
          eventId: event.id,
          userId: null,
          guestEmail: email,
          guestName: input.name,
          attendeeKey: email ? `guest:${email}` : walkInAttendeeKey(),
          status: RsvpStatus.CONFIRMED,
          isWalkIn: true,
          registeredAtDoor: true,
          guestSelfSignUp: true,
        },
        select: { id: true, checkInToken: true },
      });
      if (validated.rows.length > 0) {
        await tx.rsvpAnswer.createMany({ data: validated.rows.map((row) => ({ rsvpId: created.id, fieldId: row.fieldId, valueText: row.valueText ?? null, valueBool: row.valueBool ?? null, valueNumber: row.valueNumber ?? null, valueDate: row.valueDate ?? null })) });
      }
      if (email) {
        await enqueueRsvpConfirmation(tx, { to: email, eventTitle: event.title, status: RsvpStatus.CONFIRMED, checkInToken: created.checkInToken, guestInitiated: true });
        return { outcome: emailed, rsvpId: created.id, queuedEmail: true };
      }
      return { outcome: { state: "registered", ticketToken: created.checkInToken, rsvpId: created.id }, rsvpId: created.id };
    }, CAPACITY_TRANSACTION_OPTIONS);
  } catch (error) {
    if (isTransactionBusyError(error)) return { state: "busy" };
    // The email's unique key can only be met if the Event lock were bypassed; answer as for any address.
    if (email && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { state: "emailed" };
    throw error;
  }
  if (emailReport) emailReport.queuedEmail = committed.queuedEmail === true;
  if (committed.rsvpId) {
    emitWebhookEvent({ type: "registration.created", rsvpId: committed.rsvpId });
    // The link's hourly and daily caps count registrations made, nothing else
    // (docs/SECURITY.md). The one that fills a window tells the operators once.
    const { reached } = await recordDoorRegistration(input.key);
    if (reached) {
      reportOpsAlert({
        level: "warning",
        source: "registration",
        title: `A door registration link reached its limit for the ${reached}: guests are sent to the desk until the window ends or the link is replaced`,
        context: { event: located.id, window: reached },
      });
    }
  }
  return committed.outcome;
}
