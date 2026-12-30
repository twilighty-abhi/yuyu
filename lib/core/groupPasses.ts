import "server-only";
import { EventGroupRole, EventStatus, GroupQuestionScope, Prisma, RsvpStatus, type EventEntryMode, type RegistrationFieldType } from "@prisma/client";
import { z } from "@/lib/zod";
import { locationForRegistration } from "@/lib/onlineJoinLink";
import { prisma } from "@/lib/db";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { decideRsvpStatus, validateAndNormalizeAnswers } from "@/lib/rsvpCore";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { takesCapacity } from "@/lib/teamUnits";
import { onlinePlacesLeft, onlineRegistrationFull, takesOnlineRegistration } from "@/lib/walkInRules";
import { isRegistrationClosed } from "@/lib/registrationCutoff";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { enqueueGroupBooking } from "@/lib/outbox";
import { isValidAttendeeName } from "@/lib/validators";
import { isValidInternationalPhone, normalizeInternationalPhone } from "@/lib/phone";
import { compareGroupEvents } from "@/lib/core/eventGroups";
import { parseFieldSettings, settingsForType, submittedAnswersSchema, type FieldSettings } from "@/lib/registrationFields";
import { GUARDIAN_CONSENT_VERSION } from "@/lib/guardianConsent";
import { asksChildren, parentPhoneQuestion, questionsForChildren } from "@/lib/childRegistration";
import { isShortOfPlaces, shortOfPlacesMessage } from "@/lib/groupBookingPlaces";
import {
  generatePassManageToken,
  generateScanCode,
  generateViewToken,
  hashPassManageToken,
  isPassTokenShape,
  PENDING_PASS_MANAGE_KEPT,
  PENDING_PASS_MANAGE_PREFIX,
  PENDING_PASS_MANAGE_TTL_MS,
  pendingPassManageIdentifier,
} from "@/lib/passTokens";
import { activityLeftWithoutMainEntry, groupDateOf, lockPassTx } from "@/lib/core/passMainEntry";
import { CAPACITY_TRANSACTION_OPTIONS, isTransactionBusyError, REGISTRATION_BUSY_MESSAGE } from "@/lib/transactionBusy";

/**
 * Event-group passes (docs/EVENT_GROUPS.md): the public group page, booking,
 * the pass and manage pages, and lost-pass recovery. Every pass registration
 * is an ordinary RSVP on its event with `passId` and attendeeKey
 * `pass:<passId>`, so each event keeps its own places, waitlist, guest list
 * and check-in.
 *
 * Capacity: a booking locks every chosen Event row in id order
 * (`FOR NO KEY UPDATE`, which still excludes reserveRsvp, walk-ins,
 * cancellations, updateEvent and the group membership changes, but not a
 * door check-in's `FOR KEY SHARE`), then counts places exactly as
 * reserveRsvp does, once per event, and creates the registrations in one
 * statement. Each person takes one place. A booking holds at most
 * MAX_REGISTRATIONS_PER_BOOKING registrations (people x events) and each
 * person at most MAX_EVENTS_PER_PERSON events, so it never holds those
 * locks for long; bigger groups book in batches. A booking is never split: an event with some places left but fewer
 * than the people who chose it refuses the whole booking before anything is
 * saved, and an event that is already full waitlists everyone who chose it.
 * An event that filled in the meantime waitlists only that event, never the
 * whole booking.
 *
 * Secrets: the scan code, view token and raw manage token never reach logs,
 * audit metadata, webhooks or error messages. The raw manage token exists
 * only in the outbox payload that emails it.
 */

export { GUARDIAN_CONSENT_VERSION } from "@/lib/guardianConsent";

export type PassResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string; code?: "PASS_REQUIRED" | "HAS_CHILDREN" };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
class PassRefusal extends Error {}

const GROUP_NOT_FOUND = "Event group not found.";

/* ---------- Public group page ---------- */

export type PublicGroupField = {
  id: string;
  key: string;
  label: string;
  type: RegistrationFieldType;
  required: boolean;
  options: string[];
  helpText: string;
  placeholder: string;
  settings: FieldSettings;
  askPer: GroupQuestionScope;
  /** An "each person" question also asked of the children a parent registers. */
  askChildren: boolean;
};

export type PublicGroupEvent = {
  id: string;
  title: string;
  slug: string;
  role: EventGroupRole;
  startDateTime: string;
  endDateTime: string;
  timezone: string;
  /** The venue, or "Online" for an online event (never its meeting link). */
  location: string;
  /** Online places left; null when the event has no limit. */
  placesLeft: number | null;
  full: boolean;
  /** Walk-in only (docs/EVENT_GROUPS.md, "Walk-in entry"): shown as "No registration needed" and not offered in the form. */
  noRegistration: boolean;
};

export type PublicGroup = {
  id: string;
  organisationId: string;
  organisationSlug: string;
  organisationName: string;
  slug: string;
  title: string;
  description: string;
  coverImageUrl: string | null;
  accentColor: string | null;
  startDateTime: string;
  endDateTime: string;
  timezone: string;
  location: string;
  mapLinkUrl: string | null;
  isPublished: boolean;
  /** A parent may also register their own children (docs/EVENT_GROUPS.md, "Registering children"). */
  allowChildren: boolean;
  maxChildrenPerRegistration: number;
  collectMinorDetails: boolean;
  minorAgeLimit: number;
  activitiesNeedMainEntry: boolean;
  events: PublicGroupEvent[];
  fields: PublicGroupField[];
};

const openEventWhere = (now: Date) =>
  ({ status: EventStatus.PUBLISHED, page: { is: { isPublished: true } }, endDateTime: { gt: now } }) satisfies Prisma.EventWhereInput;

function isEventOpen(event: { status: EventStatus; endDateTime: Date; startDateTime: Date; registrationClosesAt: Date | null; registrationLeadMinutes: number | null; page: { isPublished: boolean } | null }, now: Date) {
  return event.status === EventStatus.PUBLISHED && event.page?.isPublished === true && event.endDateTime > now && !isRegistrationClosed(event, now);
}

/**
 * The public group page. Unpublished groups are visible only with
 * `preview: true`, which callers pass after checking OWNER/ADMIN on the
 * group's organisation. Lists only published, released events still open.
 */
export async function loadPublicGroup(orgSlug: string, groupSlug: string, opts: { preview?: boolean; now?: Date } = {}): Promise<PublicGroup | null> {
  const now = opts.now ?? new Date();
  const group = await prisma.eventGroup.findFirst({
    where: { slug: groupSlug, organisation: { slug: orgSlug } },
    include: {
      organisation: { select: { id: true, slug: true, name: true } },
      fields: { orderBy: { sortOrder: "asc" } },
      events: {
        where: openEventWhere(now),
        select: {
          id: true,
          title: true,
          slug: true,
          groupRole: true,
          startDateTime: true,
          endDateTime: true,
          timezone: true,
          location: true,
          isOnline: true,
          capacity: true,
          eventGroupId: true,
          entryMode: true,
          walkInPlaces: true,
          status: true,
          registrationClosesAt: true,
          registrationLeadMinutes: true,
          page: { select: { isPublished: true } },
        },
      },
    },
  });
  if (!group || (!group.isPublished && !opts.preview)) return null;
  const open = group.events.filter((event) => event.groupRole && isEventOpen(event, now));
  const confirmed = open.length
    ? await prisma.rSVP.groupBy({ by: ["eventId"], where: { eventId: { in: open.map((event) => event.id) }, status: RsvpStatus.CONFIRMED, ...takesCapacity }, _count: { _all: true } })
    : [];
  const walkIns = open.some((event) => event.entryMode === "BOTH")
    ? await prisma.rSVP.groupBy({ by: ["eventId"], where: { eventId: { in: open.map((event) => event.id) }, status: RsvpStatus.CONFIRMED, isWalkIn: true }, _count: { _all: true } })
    : [];
  const counts = new Map(confirmed.map((row) => [row.eventId, row._count._all]));
  const walkInCounts = new Map(walkIns.map((row) => [row.eventId, row._count._all]));
  const events = open
    .map((event) => {
      const taken = counts.get(event.id) ?? 0;
      const noRegistration = !takesOnlineRegistration(event);
      const placesLeft = noRegistration ? null : onlinePlacesLeft(event, { confirmed: taken, confirmedOnline: taken - (walkInCounts.get(event.id) ?? 0) });
      return {
        id: event.id,
        title: event.title,
        slug: event.slug,
        role: event.groupRole!,
        startDateTime: event.startDateTime.toISOString(),
        endDateTime: event.endDateTime.toISOString(),
        timezone: event.timezone,
        // An online event's location field is its meeting link, which a public page never shows.
        location: event.isOnline ? "Online" : event.location,
        placesLeft,
        full: placesLeft === 0,
        noRegistration,
      };
    })
    .sort(byGroupOrder);
  return {
    id: group.id,
    organisationId: group.organisation.id,
    organisationSlug: group.organisation.slug,
    organisationName: group.organisation.name,
    slug: group.slug,
    title: group.title,
    description: group.description,
    coverImageUrl: group.coverImageUrl,
    accentColor: group.accentColor,
    startDateTime: group.startDateTime.toISOString(),
    endDateTime: group.endDateTime.toISOString(),
    timezone: group.timezone,
    location: group.location,
    mapLinkUrl: group.mapLinkUrl,
    isPublished: group.isPublished,
    allowChildren: group.allowChildren,
    maxChildrenPerRegistration: group.maxChildrenPerRegistration,
    collectMinorDetails: group.collectMinorDetails,
    minorAgeLimit: group.minorAgeLimit,
    activitiesNeedMainEntry: group.activitiesNeedMainEntry,
    events,
    fields: group.fields.map((field) => ({
      id: field.id,
      key: field.key,
      label: field.label,
      type: field.type,
      required: field.required,
      options: Array.isArray(field.options) ? field.options.filter((value): value is string => typeof value === "string") : [],
      helpText: field.helpText,
      placeholder: field.placeholder,
      settings: settingsForType(field.type, parseFieldSettings(field.settings)),
      askPer: field.askPer,
      askChildren: asksChildren(field),
    })),
  };
}

/** Main entry first, then activities, each by start time (compareGroupEvents). */
function byGroupOrder(a: { role: EventGroupRole; startDateTime: string; title: string }, b: { role: EventGroupRole; startDateTime: string; title: string }) {
  return compareGroupEvents({ ...a, groupRole: a.role }, { ...b, groupRole: b.role });
}

export { groupDateOf };

/**
 * With `activitiesNeedMainEntry`, every chosen activity needs a main-entry
 * event on the same date (in the group's time zone) among `mainEntryIds`
 * (chosen now or already registered). Returns the activity titles missing one.
 */
export function activitiesWithoutMainEntry(
  chosen: ReadonlyArray<{ id: string; title: string; role: EventGroupRole; startDateTime: Date | string }>,
  heldMainEntries: ReadonlyArray<{ startDateTime: Date | string }>,
  groupTimeZone: string,
): string[] {
  const days = new Set([...chosen.filter((event) => event.role === EventGroupRole.MAIN_ENTRY), ...heldMainEntries].map((event) => groupDateOf(event.startDateTime, groupTimeZone)));
  return chosen.filter((event) => event.role === EventGroupRole.ACTIVITY && !days.has(groupDateOf(event.startDateTime, groupTimeZone))).map((event) => event.title);
}

/* ---------- Booking ---------- */

/** Registrations (people x events) one booking may create: larger groups book in batches. */
export const MAX_REGISTRATIONS_PER_BOOKING = 40;
/** Events one person may choose in one booking, or add in one go from the manage page. */
export const MAX_EVENTS_PER_PERSON = 20;
const TOO_MANY_EVENTS = `Choose at most ${MAX_EVENTS_PER_PERSON} events for one person at a time.`;
const TOO_MANY_REGISTRATIONS = `One registration can hold at most ${MAX_REGISTRATIONS_PER_BOOKING} places across events (people × events). Choose fewer events now and add the rest later from the manage link.`;
/** Ages are whole years; the largest minor age limit is 25 (Pass_age_range). */
export const MAX_CHILD_AGE = 24;

const personSchema = z
  .object({
    name: z.string().trim().min(1, "Enter a name.").max(200).refine(isValidAttendeeName, "Enter a valid name."),
    eventIds: z.array(z.string().trim().min(1).max(64)).min(1, "Choose at least one event.").max(MAX_EVENTS_PER_PERSON, TOO_MANY_EVENTS),
    answers: submittedAnswersSchema.default({}),
    isMinor: z.boolean().optional(),
    guardianName: z.string().trim().max(200).optional().default(""),
    guardianPhone: z.string().trim().max(40).optional().default(""),
    /** A child's age in years, required for children when the group collects minor details. */
    age: z.number().int("Enter an age in whole years.").min(0, "Enter a valid age.").max(120, "Enter a valid age.").optional(),
  })
  .strict();

export const groupBookingSchema = z
  .object({
    orgSlug: z.string().trim().min(1).max(128),
    groupSlug: z.string().trim().min(1).max(128),
    contactName: z.string().trim().min(1, "Enter your name.").max(200).refine(isValidAttendeeName, "Enter a valid name."),
    contactEmail: z.string().trim().toLowerCase().email("Enter a valid email address.").max(254),
    /** Answers to "once per booking" questions. */
    bookingAnswers: submittedAnswersSchema.default({}),
    /**
     * The parent first, then their children (docs/EVENT_GROUPS.md,
     * "Registering children"). Anyone after the first is registered as the
     * contact's child, only when the group allows children.
     */
    // The parent and at most 10 children (each group sets its own lower limit).
    people: z.array(personSchema).min(1).max(11, "Register yourself and at most 10 children."),
    /**
     * The parent's phone, kept as the guardian phone on each child's pass when
     * the group collects minor details. Used only when the group has no phone
     * question: otherwise the parent's answer to it is kept instead.
     */
    guardianPhone: z.string().trim().max(40).optional().default(""),
    /** The contact agreed to the guardian consent shown when a minor is registered. */
    guardianConsent: z.boolean().optional().default(false),
  })
  .strict();

type StoredField = { id: string; key: string; label: string; type: RegistrationFieldType; required: boolean; options: Prisma.JsonValue; settings: Prisma.JsonValue; askPer: GroupQuestionScope };

/**
 * Validates one person's answers together with the booking's, so a "show
 * only if" rule is judged over every group question whatever its scope
 * (saving now refuses cross-scope rules, but older questions may have one).
 * Returns the person-scope and booking-scope rows separately.
 */
function validateGroupAnswers(fields: StoredField[], bookingAnswers: Record<string, unknown>, personAnswers: Record<string, unknown>) {
  const scopeOf = new Map(fields.map((field) => [field.id, field.askPer]));
  const pick = (answers: Record<string, unknown>, scope: GroupQuestionScope) =>
    Object.fromEntries(fields.filter((field) => field.askPer === scope && field.key in answers).map((field) => [field.key, answers[field.key]]));
  const merged = { ...pick(personAnswers, GroupQuestionScope.PERSON), ...pick(bookingAnswers, GroupQuestionScope.BOOKING) };
  const result = validateAndNormalizeAnswers({ fields, answers: merged });
  if ("error" in result) return result;
  return {
    person: result.rows.filter((row) => scopeOf.get(row.fieldId) === GroupQuestionScope.PERSON),
    booking: result.rows.filter((row) => scopeOf.get(row.fieldId) === GroupQuestionScope.BOOKING),
  };
}

type LockedEvent = {
  id: string;
  title: string;
  capacity: number | null;
  privacyType: Prisma.EventGetPayload<{ select: { privacyType: true } }>["privacyType"];
  eventGroupId: string | null;
  groupRole: EventGroupRole | null;
  entryMode: EventEntryMode;
  walkInPlaces: number | null;
  startDateTime: Date;
  endDateTime: Date;
  status: EventStatus;
  registrationClosesAt: Date | null;
  registrationLeadMinutes: number | null;
  page: { isPublished: boolean } | null;
};

/**
 * Lock the chosen events in id order and check they are still open members
 * of the group. Throws a PassRefusal naming the first event that closed.
 */
/**
 * Takes a share lock on the group row first, so a booking locks group then
 * events in the same order as the organiser's group actions (which lock the
 * group FOR UPDATE, then events). Without it the booking's foreign-key share
 * lock on the group, taken after its event locks, can deadlock with them.
 */
async function lockGroupShared(tx: Prisma.TransactionClient, groupId: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "EventGroup" WHERE "id" = ${groupId} FOR SHARE`;
  if (rows.length === 0) throw new PassRefusal(GROUP_NOT_FOUND);
}

async function lockOpenGroupEvents(tx: Prisma.TransactionClient, groupId: string, eventIds: readonly string[], now: Date): Promise<LockedEvent[]> {
  const ids = [...new Set(eventIds)].sort();
  if (ids.length === 0) return [];
  // NO KEY UPDATE: exclusive against every other capacity path (they take
  // FOR UPDATE or FOR NO KEY UPDATE), but door check-ins (FOR KEY SHARE,
  // lib/checkInMutations.ts) never queue behind a booking.
  await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR NO KEY UPDATE`;
  const events = await tx.event.findMany({
    where: { id: { in: ids } },
    select: { id: true, title: true, capacity: true, privacyType: true, eventGroupId: true, groupRole: true, entryMode: true, walkInPlaces: true, startDateTime: true, endDateTime: true, status: true, registrationClosesAt: true, registrationLeadMinutes: true, page: { select: { isPublished: true } } },
  });
  if (events.length !== ids.length) throw new PassRefusal("One of the chosen events is no longer available. Refresh the page and try again.");
  for (const event of events) {
    if (event.eventGroupId !== groupId || !event.groupRole) throw new PassRefusal("One of the chosen events is no longer part of this group. Refresh the page and try again.");
    if (!isEventOpen(event, now)) throw new PassRefusal(`Registration for “${event.title}” has closed.`);
    if (!takesOnlineRegistration(event)) throw new PassRefusal(`“${event.title}” needs no registration: come along and show your pass at the door.`);
  }
  return events.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * `waiting`: someone is already on the waitlist of this limited event
 * (organisers promote by hand after a delete or a capacity raise), so a new
 * booking must not take a free place ahead of them (D5, as in lib/rsvpCore.ts).
 */
type PlaceCounts = Map<string, { confirmed: number; confirmedWalkIns: number; waiting: boolean }>;

/**
 * Places taken at each locked event, counted once per event (two grouped
 * reads) under the Event row locks. For "registration and walk-in" events,
 * online registrations stop at capacity minus the places held for the door
 * (lib/walkInRules.ts); walk-ins themselves never count against that share.
 */
async function countPlaces(tx: Prisma.TransactionClient, events: readonly LockedEvent[]): Promise<PlaceCounts> {
  const ids = events.map((event) => event.id);
  const limited = events.filter((event) => event.capacity != null).map((event) => event.id);
  const [confirmed, walkIns, waiting] = await Promise.all([
    tx.rSVP.groupBy({ by: ["eventId"], where: { eventId: { in: ids }, status: RsvpStatus.CONFIRMED, ...takesCapacity }, _count: { _all: true } }),
    tx.rSVP.groupBy({ by: ["eventId"], where: { eventId: { in: ids }, status: RsvpStatus.CONFIRMED, isWalkIn: true }, _count: { _all: true } }),
    limited.length ? tx.rSVP.groupBy({ by: ["eventId"], where: { eventId: { in: limited }, status: RsvpStatus.WAITLISTED, ...takesCapacity }, _count: { _all: true } }) : Promise.resolve([]),
  ]);
  const walkInCounts = new Map(walkIns.map((row) => [row.eventId, row._count._all]));
  const waitingIds = new Set(waiting.map((row) => row.eventId));
  return new Map(ids.map((id) => [id, { confirmed: confirmed.find((row) => row.eventId === id)?._count._all ?? 0, confirmedWalkIns: walkInCounts.get(id) ?? 0, waiting: waitingIds.has(id) }]));
}

/**
 * Registers each pass for its locked events in one statement, waitlisting
 * only events that are full. `counts` (from countPlaces, under the locks) is
 * updated as places are taken, so later people in the same booking see the
 * earlier ones. A pass already registered for an event is skipped.
 */
async function reservePassPlaces(
  tx: Prisma.TransactionClient,
  wanted: ReadonlyArray<{ pass: { id: string; name: string }; events: readonly LockedEvent[] }>,
  contactEmail: string,
  counts: PlaceCounts,
): Promise<Array<{ rsvpId: string; eventId: string; title: string; status: RsvpStatus }>> {
  const passIds = wanted.map((entry) => entry.pass.id);
  const eventIds = [...new Set(wanted.flatMap((entry) => entry.events.map((event) => event.id)))];
  const held = passIds.length && eventIds.length
    ? await tx.rSVP.findMany({ where: { passId: { in: passIds }, eventId: { in: eventIds } }, select: { passId: true, eventId: true } })
    : [];
  const heldKeys = new Set(held.map((row) => `${row.passId}:${row.eventId}`));
  const rows: Prisma.RSVPCreateManyInput[] = [];
  const titles = new Map<string, string>();
  for (const { pass, events } of wanted) {
    for (const event of events) {
      if (heldKeys.has(`${pass.id}:${event.id}`)) continue;
      heldKeys.add(`${pass.id}:${event.id}`);
      const count = counts.get(event.id) ?? { confirmed: 0, confirmedWalkIns: 0, waiting: false };
      // A limited event with people already waiting has no place for a newcomer either.
      const full = onlineRegistrationFull(event, { confirmed: count.confirmed, confirmedOnline: count.confirmed - count.confirmedWalkIns }) || count.waiting;
      // decideRsvpStatus with the place rule above: full means "no place left".
      const status = full ? RsvpStatus.WAITLISTED : decideRsvpStatus({ capacity: null, confirmedCount: count.confirmed, privacyType: event.privacyType });
      if (status === RsvpStatus.CONFIRMED) counts.set(event.id, { ...count, confirmed: count.confirmed + 1 });
      rows.push({ eventId: event.id, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail, guestName: pass.name, status });
      titles.set(event.id, event.title);
    }
  }
  if (rows.length === 0) return [];
  const created = await tx.rSVP.createManyAndReturn({ data: rows, select: { id: true, eventId: true, passId: true, status: true } });
  const byKey = new Map(created.map((row) => [`${row.passId}:${row.eventId}`, row]));
  // In the order the registrations were asked for (people, then their events).
  return rows.map((row) => {
    const saved = byKey.get(`${row.passId}:${row.eventId}`)!;
    return { rsvpId: saved.id, eventId: row.eventId!, title: titles.get(row.eventId!)!, status: saved.status };
  });
}

/**
 * Refuses the booking when an event has some places left but fewer than the
 * people in this booking who chose it, so a booking is never split silently
 * (some confirmed, some waitlisted). An event with no places left waitlists
 * everyone who chose it, as for one person. Runs under the event row locks,
 * before anything is saved.
 */
function assertRoomForEveryone(events: readonly LockedEvent[], demand: ReadonlyMap<string, number>, counts: PlaceCounts): void {
  for (const event of events) {
    const wanted = demand.get(event.id) ?? 0;
    if (event.capacity == null || wanted <= 1) continue;
    const count = counts.get(event.id) ?? { confirmed: 0, confirmedWalkIns: 0, waiting: false };
    // People already waiting: everyone in this booking joins the waitlist too.
    if (count.waiting) continue;
    // Places this booking may take online: for "registration and walk-in"
    // events, the share not held for the door (lib/walkInRules.ts).
    const left = onlinePlacesLeft(event, { confirmed: count.confirmed, confirmedOnline: count.confirmed - count.confirmedWalkIns })!;
    if (isShortOfPlaces(left, wanted)) throw new PassRefusal(shortOfPlacesMessage({ title: event.title, left, wanted }));
  }
}

/** Case- and space-insensitive name, to spot the same person entered twice. */
function nameKey(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

export type BookedPass = { name: string; viewToken: string };

export type BookingOutcome =
  /**
   * `viewToken` is the first person's pass (kept for one-person bookings);
   * `passes` lists every pass in booking order. `waitlisted` names each event
   * that put someone on its waitlist, once.
   */
  | { kind: "created"; viewToken: string; passes: BookedPass[]; waitlisted: string[] }
  /**
   * The email already has a booking in this group; nothing else is revealed,
   * not even whether a manage link was emailed this time (none within an
   * hour of the last one, or once the manage-link limit is used up): the
   * form's reply covers both (`EXISTING_BOOKING_REPLY`).
   */
  | { kind: "existing" };

/**
 * Creates a booking from the public group page. `opts.preview` lets an
 * organiser who passed the OWNER/ADMIN check register on an unpublished group.
 * Callers rate limit first (per IP and per email).
 */
export async function bookGroupPasses(
  input: unknown,
  opts: {
    userId: string | null;
    preview?: boolean;
    now?: Date;
    /** Rate check for re-sending the manage link to an existing booking's email; false skips the email. */
    allowManageLinkEmail?: (contactEmail: string) => Promise<boolean>;
  },
): Promise<PassResult<BookingOutcome>> {
  const parsed = groupBookingSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid registration.");
  const data = parsed.data;
  const now = opts.now ?? new Date();

  const group = await prisma.eventGroup.findFirst({
    where: { slug: data.groupSlug, organisation: { slug: data.orgSlug } },
    select: {
      id: true,
      title: true,
      timezone: true,
      isPublished: true,
      allowChildren: true,
      maxChildrenPerRegistration: true,
      collectMinorDetails: true,
      minorAgeLimit: true,
      activitiesNeedMainEntry: true,
      fields: { orderBy: { sortOrder: "asc" }, select: { id: true, key: true, label: true, type: true, required: true, options: true, settings: true, askPer: true } },
      events: { select: { id: true, title: true, groupRole: true, startDateTime: true } },
    },
  });
  if (!group || (!group.isPublished && !opts.preview)) return fail(GROUP_NOT_FOUND);
  // The only way to register someone else is a parent registering their own
  // children (docs/EVENT_GROUPS.md, "Registering children"): "Me and others"
  // (the legacy maxPeoplePerBooking) is no longer accepted for new bookings.
  const childCount = data.people.length - 1;
  if (childCount > 0 && !group.allowChildren) return fail("Register one person at a time.");
  if (childCount > group.maxChildrenPerRegistration) {
    return fail(group.maxChildrenPerRegistration === 1 ? "Register at most 1 child with you." : `Register at most ${group.maxChildrenPerRegistration} children with you.`);
  }
  const names = new Set<string>();
  for (const person of data.people) {
    const key = nameKey(person.name);
    if (names.has(key)) {
      // A child is never the same person as the parent, nor two children one.
      return fail(key === nameKey(data.people[0]!.name)
        ? `${person.name} is your name. Add each child with their own name.`
        : `${person.name} is in this registration twice. Each child needs their own name.`);
    }
    names.add(key);
  }
  // The guardian on each child's pass is the parent, from the details they
  // gave for themself: their name, and their answer to the group's phone
  // question. The separate `guardianPhone` is read only when the group has no
  // such question, so a client can't put a different phone on the children.
  let parentPhone: string | null = null;
  if (childCount > 0 && group.collectMinorDetails) {
    const phoneQuestion = parentPhoneQuestion(group.fields);
    const raw = phoneQuestion ? (phoneQuestion.askPer === GroupQuestionScope.BOOKING ? data.bookingAnswers : data.people[0]!.answers)[phoneQuestion.key] : data.guardianPhone;
    parentPhone = normalizeInternationalPhone(typeof raw === "string" ? raw : "");
    if (!isValidInternationalPhone(parentPhone)) {
      const where = phoneQuestion ? ` in “${phoneQuestion.label}”` : "";
      return fail(parentPhone.startsWith("+91") ? `Enter a valid 10-digit Indian mobile number${where}, so the organisers can reach you about your children.` : `Enter your phone number${where}, with the country code, so the organisers can reach you about your children.`);
    }
  }

  let bookingRows: Array<Record<string, unknown> & { fieldId: string }> = [];

  const childFields = questionsForChildren(group.fields, true);
  const groupEvents = new Map(group.events.filter((event) => event.groupRole).map((event) => [event.id, event]));
  const people: Array<{ name: string; eventIds: string[]; rows: Array<Record<string, unknown> & { fieldId: string }>; isMinor: boolean; guardianName: string | null; guardianPhone: string | null; age: number | null }> = [];
  let anyMinor = false;
  for (const [index, person] of data.people.entries()) {
    const eventIds = [...new Set(person.eventIds)];
    if (eventIds.some((id) => !groupEvents.has(id))) return fail("One of the chosen events is not part of this group. Refresh the page and try again.");
    if (group.activitiesNeedMainEntry) {
      const chosen = eventIds.map((id) => groupEvents.get(id)!).map((event) => ({ id: event.id, title: event.title, role: event.groupRole!, startDateTime: event.startDateTime }));
      const missing = activitiesWithoutMainEntry(chosen, [], group.timezone);
      if (missing.length) return fail(`Also choose a main-entry event on the same day as “${missing[0]}”.`);
    }
    // Children answer only the "each person" questions asked of children;
    // anything sent for another question is ignored, and none is required of them.
    const answers = validateGroupAnswers(index > 0 ? childFields : group.fields, data.bookingAnswers, person.answers);
    if ("error" in answers) return fail(answers.error);
    // Booking-scope answers are the contact's; the first person is the contact.
    if (people.length === 0) bookingRows = answers.booking;
    let isMinor = false;
    let guardianName: string | null = null;
    let guardianPhone: string | null = null;
    let age: number | null = null;
    if (index > 0) {
      // A child: always a minor, with the contact (their parent) as guardian.
      if (group.collectMinorDetails) {
        if (person.age === undefined) return fail(`Enter ${person.name}'s age.`);
        if (person.age >= group.minorAgeLimit || person.age > MAX_CHILD_AGE) return fail(`${person.name} is ${person.age}: only children under ${group.minorAgeLimit} can be registered by a parent. Adults register themselves.`);
        age = person.age;
      }
      people.push({ name: person.name, eventIds, rows: answers.person, isMinor: true, guardianName: data.contactName, guardianPhone: parentPhone, age });
      anyMinor = true;
      continue;
    }
    if (group.collectMinorDetails) {
      if (person.isMinor === undefined) return fail(`Say whether ${person.name} is under the age limit.`);
      isMinor = person.isMinor;
      if (isMinor) {
        if (!person.guardianName || !isValidAttendeeName(person.guardianName)) return fail(`Enter the name of ${person.name}'s parent or guardian.`);
        const phone = normalizeInternationalPhone(person.guardianPhone);
        if (!isValidInternationalPhone(phone)) {
          return fail(phone.startsWith("+91") ? `Enter a valid 10-digit Indian mobile number for ${person.name}'s parent or guardian.` : `Enter a phone number for ${person.name}'s parent or guardian, with the country code.`);
        }
        guardianName = person.guardianName;
        guardianPhone = phone;
        anyMinor = true;
      }
    }
    people.push({ name: person.name, eventIds, rows: answers.person, isMinor, guardianName, guardianPhone, age });
  }
  if (anyMinor && !data.guardianConsent) return fail(childCount > 0 ? "Agree to registering your children before you register." : "A parent or guardian must agree before a minor can be registered.");

  // Before any lock: a booking's work, and the time it holds its events'
  // row locks, is bounded by the registrations it creates.
  if (registrationsInBooking(people) > MAX_REGISTRATIONS_PER_BOOKING) return fail(TOO_MANY_REGISTRATIONS);

  const manage = generatePassManageToken();
  const demand = new Map<string, number>();
  for (const person of people) for (const id of person.eventIds) demand.set(id, (demand.get(id) ?? 0) + 1);
  let outcome: { passes: BookedPass[]; created: Array<{ rsvpId: string; title: string; status: RsvpStatus }> };
  try {
    outcome = await prisma.$transaction(async (tx) => {
      await lockGroupShared(tx, group.id);
      await setRsvpChangeReason(tx, "register");
      // The organiser may have turned children off or lowered the limit since
      // the form loaded: re-read under the group share lock (a settings update waits for it).
      if (childCount > 0) {
        const settings = await tx.eventGroup.findUnique({ where: { id: group.id }, select: { allowChildren: true, maxChildrenPerRegistration: true } });
        if (!settings?.allowChildren) throw new PassRefusal("Register one person at a time.");
        if (childCount > settings.maxChildrenPerRegistration) throw new PassRefusal(settings.maxChildrenPerRegistration === 1 ? "Register at most 1 child with you." : `Register at most ${settings.maxChildrenPerRegistration} children with you.`);
      }
      const existing = await tx.passBooking.findUnique({ where: { eventGroupId_contactEmail: { eventGroupId: group.id, contactEmail: data.contactEmail } }, select: { id: true } });
      if (existing) throw new ExistingBooking();
      const events = await lockOpenGroupEvents(tx, group.id, people.flatMap((person) => person.eventIds), now);
      const byId = new Map(events.map((event) => [event.id, event]));
      const counts = await countPlaces(tx, events);
      assertRoomForEveryone(events, demand, counts);
      const created = await tx.passBooking.create({
        data: {
          eventGroupId: group.id,
          contactName: data.contactName,
          contactEmail: data.contactEmail,
          userId: opts.userId,
          manageTokenHash: manage.hash,
          guardianConsentAt: anyMinor ? now : null,
          consentTextVersion: anyMinor ? GUARDIAN_CONSENT_VERSION : null,
          answers: { create: bookingRows.map((row) => ({ ...row })) },
        },
        select: { id: true },
      });
      const passes: BookedPass[] = [];
      const wanted: Array<{ pass: { id: string; name: string }; events: LockedEvent[] }> = [];
      for (const [index, person] of people.entries()) {
        const pass = await tx.pass.create({
          data: {
            bookingId: created.id,
            eventGroupId: group.id,
            name: person.name,
            isMinor: person.isMinor,
            guardianName: person.guardianName,
            guardianPhone: person.guardianPhone,
            age: person.age,
            isChild: index > 0,
            scanCode: generateScanCode(),
            viewToken: generateViewToken(),
            sortOrder: index,
            answers: { create: person.rows.map((row) => ({ ...row, bookingId: created.id })) },
          },
          select: { id: true, name: true, viewToken: true },
        });
        passes.push({ name: pass.name, viewToken: pass.viewToken });
        wanted.push({ pass, events: person.eventIds.map((id) => byId.get(id)!) });
      }
      const rsvps = await reservePassPlaces(tx, wanted, data.contactEmail, counts);
      await enqueueGroupBooking(tx, { to: data.contactEmail, bookingId: created.id, manageToken: manage.raw, reason: "booked" });
      return { passes, created: rsvps };
    }, CAPACITY_TRANSACTION_OPTIONS);
  } catch (error) {
    if (error instanceof PassRefusal) return fail(error.message);
    if (isTransactionBusyError(error)) return fail(REGISTRATION_BUSY_MESSAGE);
    if (error instanceof ExistingBooking || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && String(error.meta?.target ?? "").includes("contactEmail"))) {
      if (!opts.allowManageLinkEmail || (await opts.allowManageLinkEmail(data.contactEmail))) await sendManageLink(group.id, data.contactEmail, "existing");
      return { ok: true, data: { kind: "existing" } };
    }
    throw error;
  }
  for (const row of outcome.created) emitWebhookEvent({ type: "registration.created", rsvpId: row.rsvpId });
  return {
    ok: true,
    data: {
      kind: "created",
      viewToken: outcome.passes[0]!.viewToken,
      passes: outcome.passes,
      waitlisted: [...new Set(outcome.created.filter((row) => row.status === RsvpStatus.WAITLISTED).map((row) => row.title))],
    },
  };
}

class ExistingBooking extends Error {}

/** The registrations a booking asks for: each person's distinct events, summed. */
export function registrationsInBooking(people: ReadonlyArray<{ eventIds: readonly string[] }>): number {
  return people.reduce((sum, person) => sum + new Set(person.eventIds).size, 0);
}

/** A booking's manage link is reissued at most this often (its updatedAt moves on each reissue). */
export const MANAGE_LINK_RESEND_MS = 60 * 60_000;

/**
 * Emails a new manage link for lost passes and for a second registration
 * with the same email. The new link waits beside the booking's current one
 * (`pendingPassManageIdentifier`, lib/passTokens.ts) until a change is made through it,
 * so a request by someone who only knows the address never breaks the link
 * the contact already holds. Silently does nothing when there is no booking,
 * so replies never reveal one. Returns whether an email was queued; the
 * replies ignore it.
 */
async function sendManageLink(groupId: string, contactEmail: string, reason: "existing" | "lost"): Promise<boolean> {
  const manage = generatePassManageToken();
  return prisma.$transaction(async (tx) => {
    // The booking row is locked before the waiting links, as claimPendingManageLink locks it.
    const [booking] = await tx.$queryRaw<Array<{ id: string; updatedAt: Date }>>`
      SELECT "id", "updatedAt" FROM "PassBooking" WHERE "eventGroupId" = ${groupId} AND "contactEmail" = ${contactEmail} FOR UPDATE`;
    if (!booking) return false;
    // At most one manage-link email per booking an hour (plus per-email rate
    // limits in the actions), so repeated requests with someone else's
    // address send them few emails. The reply to the requester is the same
    // either way.
    const now = new Date();
    if (now.getTime() - booking.updatedAt.getTime() < MANAGE_LINK_RESEND_MS) return false;
    const identifier = pendingPassManageIdentifier(booking.id);
    // Moves updatedAt on, which starts the hour above; the current link is untouched.
    await tx.passBooking.update({ where: { id: booking.id }, data: { updatedAt: now } });
    await tx.verificationToken.deleteMany({ where: { identifier, expires: { lte: now } } });
    const waiting = await tx.verificationToken.findMany({ where: { identifier }, orderBy: { expires: "desc" }, skip: PENDING_PASS_MANAGE_KEPT - 1, select: { token: true } });
    if (waiting.length > 0) await tx.verificationToken.deleteMany({ where: { identifier, token: { in: waiting.map((row) => row.token) } } });
    await tx.verificationToken.create({ data: { identifier, token: manage.hash, expires: new Date(now.getTime() + PENDING_PASS_MANAGE_TTL_MS) } });
    await enqueueGroupBooking(tx, { to: contactEmail, bookingId: booking.id, manageToken: manage.raw, reason });
    return true;
  });
}

export const lostPassSchema = z
  .object({
    orgSlug: z.string().trim().min(1).max(128),
    groupSlug: z.string().trim().min(1).max(128),
    email: z.string().trim().toLowerCase().email("Enter a valid email address.").max(254),
  })
  .strict();

/** The same reply whether or not the email has a booking. Callers rate limit per IP and per email. */
export const LOST_PASS_REPLY = "If that email has registered for this group, we've sent it a new link to its passes. We send at most one an hour, so check that inbox for an earlier one too.";

export async function requestLostPass(input: unknown): Promise<PassResult<{ message: string }>> {
  const parsed = lostPassSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Enter a valid email address.");
  const group = await prisma.eventGroup.findFirst({
    where: { slug: parsed.data.groupSlug, organisation: { slug: parsed.data.orgSlug }, isPublished: true },
    select: { id: true },
  });
  if (group) await sendManageLink(group.id, parsed.data.email, "lost");
  return { ok: true, data: { message: LOST_PASS_REPLY } };
}

/* ---------- Pass page (read-only) ---------- */

export type PassEventView = {
  eventId: string;
  title: string;
  role: EventGroupRole;
  startDateTime: string;
  endDateTime: string;
  timezone: string;
  location: string;
  status: RsvpStatus;
  checkedInAt: string | null;
};

export type PassView = {
  name: string;
  /** The QR content. Shown only to the holder of the view token. */
  scanCode: string;
  group: { title: string; slug: string; organisationSlug: string; organisationName: string; accentColor: string | null; timezone: string };
  events: PassEventView[];
};

const passEventsSelect = {
  where: { eventId: { not: null } },
  select: {
    status: true,
    checkedInAt: true,
    event: { select: { id: true, title: true, groupRole: true, startDateTime: true, endDateTime: true, timezone: true, location: true, isOnline: true } },
  },
} satisfies Prisma.Pass$rsvpsArgs;

function toPassEvents(rows: Prisma.RSVPGetPayload<{ select: (typeof passEventsSelect)["select"] }>[]): PassEventView[] {
  return rows
    .filter((row) => row.event?.groupRole)
    .map((row) => ({
      eventId: row.event!.id,
      title: row.event!.title,
      role: row.event!.groupRole!,
      startDateTime: row.event!.startDateTime.toISOString(),
      endDateTime: row.event!.endDateTime.toISOString(),
      timezone: row.event!.timezone,
      // An online event's meeting link only for a confirmed place (lib/onlineJoinLink.ts).
      location: locationForRegistration(row.event!, row.status),
      status: row.status,
      checkedInAt: row.checkedInAt?.toISOString() ?? null,
    }))
    .sort(byGroupOrder);
}

/** One pass, read-only, by its view token. Never includes the manage link or the contact's email. */
export async function getPassView(viewToken: unknown): Promise<PassView | null> {
  if (!isPassTokenShape(viewToken)) return null;
  const pass = await prisma.pass.findUnique({
    where: { viewToken },
    select: {
      name: true,
      scanCode: true,
      eventGroup: { select: { title: true, slug: true, accentColor: true, timezone: true, organisation: { select: { slug: true, name: true } } } },
      rsvps: passEventsSelect,
    },
  });
  if (!pass) return null;
  return {
    name: pass.name,
    scanCode: pass.scanCode,
    group: {
      title: pass.eventGroup.title,
      slug: pass.eventGroup.slug,
      organisationSlug: pass.eventGroup.organisation.slug,
      organisationName: pass.eventGroup.organisation.name,
      accentColor: pass.eventGroup.accentColor,
      timezone: pass.eventGroup.timezone,
    },
    events: toPassEvents(pass.rsvps),
  };
}

/** For /ticket/{token}: the view token of the pass a registration belongs to, or null for an ordinary ticket. */
export async function passViewTokenForTicket(checkInToken: string): Promise<string | null> {
  const rsvp = await prisma.rSVP.findUnique({ where: { checkInToken }, select: { pass: { select: { viewToken: true } } } });
  return rsvp?.pass?.viewToken ?? null;
}

/* ---------- Manage page ---------- */

/** `isChild`: a child the contact registered; `isContact`: the contact's own pass. Cancelling the contact's place at an event also cancels the children's there (with `withChildren`). */
export type ManagePass = { id: string; name: string; viewToken: string; isChild: boolean; isContact: boolean; events: PassEventView[] };
export type ManageView = {
  contactName: string;
  group: PublicGroup;
  passes: ManagePass[];
};

const manageBookingSelect = {
  id: true,
  contactName: true,
  contactEmail: true,
  eventGroupId: true,
  eventGroup: { select: { slug: true, timezone: true, activitiesNeedMainEntry: true, organisation: { select: { slug: true } } } },
  passes: { orderBy: { sortOrder: "asc" }, select: { id: true, name: true, viewToken: true, isChild: true, sortOrder: true, rsvps: passEventsSelect } },
} satisfies Prisma.PassBookingSelect;

type ManagedBooking = Prisma.PassBookingGetPayload<{ select: typeof manageBookingSelect }>;

/**
 * The booking behind a manage link: its current link, or a reissued link
 * still waiting (`sendManageLink`). Opening a waiting link only reads
 * (`claim: false`), so a mail scanner that opens it changes nothing; the
 * first change made through it (`claim: true`: adding or cancelling) makes it
 * the booking's link. Unknown, expired and retired links are null.
 */
async function bookingByManageToken(rawToken: unknown, opts: { claim: boolean }): Promise<ManagedBooking | null> {
  if (!isPassTokenShape(rawToken)) return null;
  const hash = hashPassManageToken(rawToken);
  const current = await prisma.passBooking.findUnique({ where: { manageTokenHash: hash }, select: manageBookingSelect });
  if (current) return current;
  const bookingId = await waitingManageLinkBooking(hash);
  if (!bookingId) return null;
  return opts.claim ? claimPendingManageLink(bookingId, hash) : prisma.passBooking.findUnique({ where: { id: bookingId }, select: manageBookingSelect });
}

/** The booking id of a live waiting link with this digest, or null. */
async function waitingManageLinkBooking(hash: string, now: Date = new Date()): Promise<string | null> {
  const pending = await prisma.verificationToken.findUnique({ where: { token: hash }, select: { identifier: true, expires: true } });
  if (!pending || !pending.identifier.startsWith(PENDING_PASS_MANAGE_PREFIX) || pending.expires <= now) return null;
  return pending.identifier.slice(PENDING_PASS_MANAGE_PREFIX.length);
}

/**
 * The first change made through a reissued manage link: it becomes the
 * booking's link, and the old link and every other waiting one stop working.
 * The booking row is locked first, as `sendManageLink` locks it before it
 * touches the waiting links, so two waiting links used at once take turns:
 * the first becomes the link and the second is then no longer valid (or, for
 * the same link twice, finds it current).
 */
async function claimPendingManageLink(bookingId: string, hash: string, now: Date = new Date()): Promise<ManagedBooking | null> {
  const identifier = pendingPassManageIdentifier(bookingId);
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "PassBooking" WHERE "id" = ${bookingId} FOR UPDATE`;
    if (locked.length === 0) return null;
    const consumed = await tx.verificationToken.deleteMany({ where: { identifier, token: hash, expires: { gt: now } } });
    if (consumed.count === 0) return tx.passBooking.findUnique({ where: { manageTokenHash: hash }, select: manageBookingSelect });
    await tx.verificationToken.deleteMany({ where: { identifier } });
    return tx.passBooking.update({ where: { id: bookingId }, data: { manageTokenHash: hash }, select: manageBookingSelect });
  });
}

/** The manage page for a booking. The token is the capability; it works whether or not the group is published. */
export async function getManageView(rawToken: unknown): Promise<ManageView | null> {
  const booking = await bookingByManageToken(rawToken, { claim: false });
  if (!booking) return null;
  const group = await loadPublicGroup(booking.eventGroup.organisation.slug, booking.eventGroup.slug, { preview: true });
  if (!group) return null;
  return {
    contactName: booking.contactName,
    group,
    passes: booking.passes.map((pass) => ({ id: pass.id, name: pass.name, viewToken: pass.viewToken, isChild: pass.isChild, isContact: pass.sortOrder === 0, events: toPassEvents(pass.rsvps) })),
  };
}

const manageAddSchema = z.object({ passId: z.string().trim().min(1).max(64), eventIds: z.array(z.string().trim().min(1).max(64)).min(1).max(MAX_EVENTS_PER_PERSON) }).strict();

/** Adds events to one pass in the booking. Full events waitlist only themselves. */
export async function addEventsWithManageToken(rawToken: unknown, input: unknown, opts: { now?: Date } = {}): Promise<PassResult<{ waitlisted: string[] }>> {
  const booking = await bookingByManageToken(rawToken, { claim: true });
  if (!booking) return fail("This link is no longer valid. Ask for a new one from the group page.");
  const parsed = manageAddSchema.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues.some((issue) => issue.code === "too_big" && issue.path[0] === "eventIds") ? TOO_MANY_EVENTS : "Choose at least one event.");
  const pass = booking.passes.find((row) => row.id === parsed.data.passId);
  if (!pass) return fail("Pass not found.");
  const now = opts.now ?? new Date();
  let created: Array<{ rsvpId: string; title: string; status: RsvpStatus }>;
  try {
    created = await prisma.$transaction(async (tx) => {
      await lockGroupShared(tx, booking.eventGroupId);
      await setRsvpChangeReason(tx, "register");
      const events = await lockOpenGroupEvents(tx, booking.eventGroupId, parsed.data.eventIds, now);
      // Serialises with a cancellation of this pass's main entry (lib/core/passMainEntry.ts).
      await lockPassTx(tx, pass.id);
      if (booking.eventGroup.activitiesNeedMainEntry) {
        const held = await tx.rSVP.findMany({
          where: { passId: pass.id, status: { not: RsvpStatus.REJECTED }, event: { groupRole: EventGroupRole.MAIN_ENTRY } },
          select: { event: { select: { startDateTime: true } } },
        });
        const missing = activitiesWithoutMainEntry(
          events.map((event) => ({ id: event.id, title: event.title, role: event.groupRole!, startDateTime: event.startDateTime })),
          held.flatMap((row) => (row.event ? [row.event] : [])),
          booking.eventGroup.timezone,
        );
        if (missing.length) throw new PassRefusal(`Also choose a main-entry event on the same day as “${missing[0]}”.`);
      }
      const added = await reservePassPlaces(tx, [{ pass, events }], booking.contactEmail, await countPlaces(tx, events));
      if (added.length === 0) throw new PassRefusal(`${pass.name} is already registered for ${events.length === 1 ? "that event" : "those events"}.`);
      return added;
    }, CAPACITY_TRANSACTION_OPTIONS);
  } catch (error) {
    if (error instanceof PassRefusal) return fail(error.message);
    if (isTransactionBusyError(error)) return fail(REGISTRATION_BUSY_MESSAGE);
    throw error;
  }
  for (const row of created) emitWebhookEvent({ type: "registration.created", rsvpId: row.rsvpId });
  return { ok: true, data: { waitlisted: created.filter((row) => row.status === RsvpStatus.WAITLISTED).map((row) => row.title) } };
}

const manageCancelSchema = z
  .object({
    passId: z.string().trim().min(1).max(64),
    eventId: z.string().trim().min(1).max(64),
    /** Cancelling the parent's place also cancels their children's at that event; the contact confirmed it. */
    withChildren: z.boolean().optional(),
  })
  .strict();

/**
 * Cancels one pass's registration for one event through the ordinary cancel
 * path (lib/core/rsvpCancel.ts), so the waitlist moves up exactly as for any
 * other registration. A checked-in registration can't be cancelled, and that
 * path also refuses a main entry an activity still needs
 * (lib/core/passMainEntry.ts), under the pass lock.
 */
export async function cancelEventWithManageToken(rawToken: unknown, input: unknown): Promise<PassResult> {
  const booking = await bookingByManageToken(rawToken, { claim: true });
  if (!booking) return fail("This link is no longer valid. Ask for a new one from the group page.");
  const parsed = manageCancelSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid request.");
  if (!booking.passes.some((pass) => pass.id === parsed.data.passId)) return fail("Pass not found.");
  const rsvp = await prisma.rSVP.findUnique({
    where: { eventId_passId: { eventId: parsed.data.eventId, passId: parsed.data.passId } },
    select: { checkInToken: true },
  });
  if (!rsvp) return fail("This pass isn't registered for that event.");
  const result = await cancelRsvpForUser(null, { checkInToken: rsvp.checkInToken, ...(parsed.data.withChildren ? { withChildren: true } : {}) }, { historyReason: "pass-cancel" });
  if (result.ok) return { ok: true, data: undefined };
  return result.code === "HAS_CHILDREN" ? { ok: false, error: result.error, code: "HAS_CHILDREN" } : fail(result.error);
}

const manageCancelManySchema = z.object({ passId: z.string().trim().min(1).max(64).optional() }).strict();

export type CancelManyOutcome = {
  /** Registrations cancelled. */
  cancelled: number;
  /** "Name at “Event”" for registrations kept because the person has checked in (or a checked-in activity needs that main entry). */
  kept: string[];
};

/**
 * Cancels every registration of one person (`passId`) or of the whole
 * booking (no `passId`) through the ordinary cancel path, so each event's
 * waitlist moves up as for any other cancellation. Activities go before main
 * entries, so the "activities need main entry" rule never blocks a full
 * cancellation; registrations already checked in are kept and listed. The
 * passes themselves stay, so their links keep working and show no events.
 * The caller rate limits per manage token and IP once for the whole request.
 */
export async function cancelManyWithManageToken(rawToken: unknown, input: unknown): Promise<PassResult<CancelManyOutcome>> {
  const booking = await bookingByManageToken(rawToken, { claim: true });
  if (!booking) return fail("This link is no longer valid. Ask for a new one from the group page.");
  const parsed = manageCancelManySchema.safeParse(input);
  if (!parsed.success) return fail("Invalid request.");
  return cancelBookingRegistrations(booking, parsed.data.passId);
}

/**
 * Cancels every registration of a whole booking, found by id, the same way
 * as the manage link's "Cancel everything". For callers that have already
 * proved the right to the booking another way (a guest's data request link
 * for the booking's contact address, lib/core/guestData.ts) and rate limited
 * the request.
 */
export async function cancelWholeBookingById(bookingId: string): Promise<PassResult<CancelManyOutcome>> {
  const booking = await prisma.passBooking.findUnique({ where: { id: bookingId }, select: manageBookingSelect });
  if (!booking) return fail("Booking not found.");
  return cancelBookingRegistrations(booking);
}

async function cancelBookingRegistrations(booking: ManagedBooking, passId?: string): Promise<PassResult<CancelManyOutcome>> {
  // The contact of a family (a booking with children): their registration
  // goes with the children's, so cancelling the contact cancels the family.
  const familyContact = passId ? booking.passes.find((pass) => pass.id === passId && pass.sortOrder === 0 && booking.passes.some((other) => other.isChild)) : undefined;
  const chosen = passId && !familyContact ? booking.passes.filter((pass) => pass.id === passId) : booking.passes;
  if (chosen.length === 0) return fail("Pass not found.");
  // Children first, so the contact's registrations never wait on theirs.
  const passes = [...chosen].sort((a, b) => Number(b.isChild) - Number(a.isChild));

  let cancelled = 0;
  const kept: string[] = [];
  for (const pass of passes) {
    const rsvps = await prisma.rSVP.findMany({
      where: { passId: pass.id, eventId: { not: null } },
      select: { checkInToken: true, checkedInAt: true, eventId: true, event: { select: { title: true, groupRole: true, startDateTime: true } } },
    });
    // Activities first, so a main entry is never refused for an activity still held.
    rsvps.sort((a, b) => (a.event?.groupRole === b.event?.groupRole ? 0 : a.event?.groupRole === EventGroupRole.ACTIVITY ? -1 : 1));
    for (const rsvp of rsvps) {
      const label = `${pass.name} at “${rsvp.event?.title ?? "an event"}”`;
      if (rsvp.checkedInAt) {
        kept.push(label);
        continue;
      }
      if (booking.eventGroup.activitiesNeedMainEntry && rsvp.event?.groupRole === EventGroupRole.MAIN_ENTRY && rsvp.eventId) {
        if (await activityLeftWithoutMainEntry(prisma, pass.id, rsvp.eventId, rsvp.event.startDateTime, booking.eventGroup.timezone)) {
          kept.push(label);
          continue;
        }
      }
      const result = await cancelRsvpForUser(null, { checkInToken: rsvp.checkInToken, withChildren: true }, { callerRateLimited: true, historyReason: "pass-cancel" });
      if (result.ok) cancelled += 1;
      // Checked in meanwhile (or already gone): keep going with the rest.
      else if (result.error !== "RSVP not found.") kept.push(label);
    }
  }
  return { ok: true, data: { cancelled, kept } };
}

/* ---------- Print all passes ---------- */

/**
 * The passes for the print page, by their view tokens. Each view token is
 * already a read-only capability for its own pass (and a printed pass shows
 * the same QR code), so a print link reveals nothing beyond its passes. All
 * tokens must belong to one booking; anything else is "not found".
 */
export async function getPrintPasses(viewTokens: unknown): Promise<PassView[] | null> {
  if (!Array.isArray(viewTokens) || viewTokens.length === 0 || viewTokens.length > 20 || !viewTokens.every(isPassTokenShape)) return null;
  const unique = [...new Set(viewTokens as string[])];
  const rows = await prisma.pass.findMany({
    where: { viewToken: { in: unique } },
    orderBy: { sortOrder: "asc" },
    select: {
      name: true,
      scanCode: true,
      bookingId: true,
      eventGroup: { select: { title: true, slug: true, accentColor: true, timezone: true, organisation: { select: { slug: true, name: true } } } },
      rsvps: passEventsSelect,
    },
  });
  if (rows.length !== unique.length || new Set(rows.map((row) => row.bookingId)).size !== 1) return null;
  return rows.map((pass) => ({
    name: pass.name,
    scanCode: pass.scanCode,
    group: {
      title: pass.eventGroup.title,
      slug: pass.eventGroup.slug,
      organisationSlug: pass.eventGroup.organisation.slug,
      organisationName: pass.eventGroup.organisation.name,
      accentColor: pass.eventGroup.accentColor,
      timezone: pass.eventGroup.timezone,
    },
    events: toPassEvents(pass.rsvps),
  }));
}
