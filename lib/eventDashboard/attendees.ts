import "server-only";

import { cache } from "react";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  ATTENDEES_PAGE_SIZE,
  ATTENDEE_ATTENDANCE_FILTERS,
  ATTENDEE_ORDER,
  ATTENDEE_STATUS_FILTERS,
  attendanceBadgeState,
  attendeeAttendanceWhere,
  attendeeBaseWhere,
  attendeeCursorWhere,
  attendeeListViewSchema,
  attendeeScopeWhere,
  attendeeStatusWhere,
  type AttendeeAttendanceFilter,
  type AttendeeScope,
  type AttendeeStatusFilter,
  attendeeCheckInDay,
} from "@/lib/attendeeListQuery";
import { checkInDayFromDbDate, eventCheckInDays } from "@/lib/checkInDays";
import { encodeTimeCursor } from "@/lib/keysetCursor";
import { normaliseEmailAddress } from "@/lib/email/emailKey";
import { bouncingAddresses } from "@/lib/email/suppressions";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { optedOutAddresses } from "@/lib/email/preferences";

/*
 * Guests · People, one bounded page at a time (docs/TEAMS.md). Filters,
 * search and the chip counts all run in PostgreSQL, so every registration
 * can be found however many there are. Callers must have authorised the
 * scope for registration management (`canManageRegistrationsFor`); the
 * scope's organisation is re-checked inside each query.
 */

const groupAnswerSelect = {
  fieldId: true,
  valueText: true,
  valueBool: true,
  valueNumber: true,
  valueDate: true,
  field: { select: { label: true, sortOrder: true } },
} satisfies Prisma.PassAnswerSelect;

/** Event-group pass details for Guests · People (docs/EVENT_GROUPS.md); registration managers only. */
export const passDetailsSelect = {
  bookingId: true,
  sortOrder: true,
  isChild: true,
  isMinor: true,
  guardianName: true,
  guardianPhone: true,
  age: true,
  answers: { select: groupAnswerSelect },
  booking: { select: { contactName: true, contactEmail: true, dataRemovedAt: true, guardianConsentAt: true, consentTextVersion: true, answers: { where: { passId: null }, select: groupAnswerSelect } } },
} satisfies Prisma.PassSelect;

export type PassDetails = Prisma.PassGetPayload<{ select: typeof passDetailsSelect }>;

function groupAnswerText(answer: { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null }): string | null {
  return answer.valueText
    ?? (answer.valueBool != null ? (answer.valueBool ? "Yes" : "No") : null)
    ?? (answer.valueNumber != null ? String(answer.valueNumber) : null)
    ?? (answer.valueDate != null ? answer.valueDate.toISOString().slice(0, 10) : null);
}

/**
 * The group's answers for one pass (its own "each person" answers and the
 * booking's "once per booking" answers), one entry per question in the
 * group's order, multi-choice values joined. Keyed by field id.
 */
export function passGroupAnswers(pass: PassDetails): Array<{ fieldId: string; label: string; value: string }> {
  const byField = new Map<string, { label: string; sortOrder: number; values: string[] }>();
  for (const answer of [...pass.booking.answers, ...pass.answers]) {
    const value = groupAnswerText(answer);
    if (!value) continue;
    const entry = byField.get(answer.fieldId) ?? { label: answer.field.label, sortOrder: answer.field.sortOrder, values: [] };
    entry.values.push(value);
    byField.set(answer.fieldId, entry);
  }
  return [...byField.entries()]
    .sort((a, b) => a[1].sortOrder - b[1].sortOrder)
    .map(([fieldId, entry]) => ({ fieldId, label: entry.label, value: entry.values.join(", ") }));
}

/** Booking and guardian details shown with a pass registration (no group answers). */
export function passBookingDetails(pass: PassDetails): Array<{ label: string; value: string }> {
  const details = [{ label: "Booked by", value: `${pass.booking.contactName} (${pass.booking.contactEmail})` }];
  // After "Remove personal details" (docs/EVENT_GROUPS.md) say so, rather than
  // showing blanks that read as "not a minor" or "no answers".
  if (pass.booking.dataRemovedAt) {
    details.push({ label: "Personal details", value: `Removed on ${pass.booking.dataRemovedAt.toISOString().slice(0, 10)}` });
    return details;
  }
  if (pass.isMinor) {
    details.push({ label: "Minor", value: "Yes" });
    if (pass.age != null) details.push({ label: "Age", value: String(pass.age) });
    if (pass.guardianName) details.push({ label: "Parent or guardian", value: pass.guardianName });
    if (pass.guardianPhone) details.push({ label: "Guardian phone", value: pass.guardianPhone });
    // The contact agreed once for every minor in the booking.
    if (pass.booking.guardianConsentAt) details.push({ label: "Guardian consent", value: consentText(pass.booking.guardianConsentAt, pass.booking.consentTextVersion) });
  }
  return details;
}

/** "2027-01-04 10:15 UTC (version 2026-12-1)": when a parent agreed to the guardian consent, and to which wording. */
export function consentText(at: Date, version: string | null | undefined): string {
  const when = `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return version ? `${when} (version ${version})` : when;
}

/** A single-event child's parent and consent, from the snapshot kept on the child's own row (docs/FEATURES.md, "Registering children"). */
export function childGuardianDetails(rsvp: { guardianName: string | null; guardianEmail: string | null; guardianConsentAt: Date | null; guardianConsentVersion: string | null }): Array<{ label: string; value: string }> {
  const details: Array<{ label: string; value: string }> = [];
  const who = [rsvp.guardianName?.trim(), rsvp.guardianEmail ? `(${rsvp.guardianEmail})` : null].filter(Boolean).join(" ");
  if (who) details.push({ label: "Parent or guardian", value: who });
  if (rsvp.guardianConsentAt) details.push({ label: "Guardian consent", value: consentText(rsvp.guardianConsentAt, rsvp.guardianConsentVersion) });
  return details;
}

/** Whether a registration is a child a parent registered: a single-event child key, or a child's pass. */
export function isChildRegistration(rsvp: { attendeeKey: string; pass?: { isChild: boolean } | null }): boolean {
  return (typeof rsvp.attendeeKey === "string" && rsvp.attendeeKey.startsWith("child:")) || rsvp.pass?.isChild === true;
}

const attendeeIncludeBase = {
  user: { select: { id: true, name: true, email: true } },
  answers: { include: { field: true } },
  team: { select: { id: true, name: true, leaderRsvpId: true } },
  checkInListRecords: { select: { checkedInAt: true, list: { select: { name: true, archived: true } } }, orderBy: { list: { sortOrder: "asc" } } },
  // Attendance confirmation reply only; the check's token hash is never read.
  attendanceCheck: { select: { response: true, respondedAt: true, note: true } },
  // Event-group passes: who booked, guardian details and the group's answers. Never the scan code or tokens.
  pass: { select: passDetailsSelect },
  // A parent's children registered with them on this event (docs/FEATURES.md, "Registering children").
  childRsvps: { select: { id: true, guestName: true, status: true, attendeeKey: true }, orderBy: { attendeeKey: "asc" } },
  // A sponsor staff pass (docs/SPONSOR_PORTAL.md): the sponsor's name only.
  sponsor: { select: { name: true } },
} satisfies Prisma.RSVPInclude;

/** Per-day entry check-ins (docs/DAILY_CHECK_IN.md), loaded only for events that use them. */
const attendeeIncludeWithDays = {
  ...attendeeIncludeBase,
  dayCheckIns: { select: { day: true, checkedInAt: true }, orderBy: { day: "asc" } },
} satisfies Prisma.RSVPInclude;

type AttendeeRecord = Prisma.RSVPGetPayload<{ include: typeof attendeeIncludeBase }> & { dayCheckIns?: Array<{ day: Date; checkedInAt: Date }> };

type FamilyChild = { id: string; name: string; status: AttendeeRecord["status"] };

/**
 * The children of each family contact on a page of event-group registrations:
 * for a booking contact's registration (pass sortOrder 0), the registrations
 * at the same event of the booking's child passes. Keyed by the contact's RSVP id.
 */
async function passFamilyChildren(records: readonly AttendeeRecord[]): Promise<Map<string, FamilyChild[]>> {
  const contacts = records.filter((record) => record.pass && record.pass.sortOrder === 0 && !record.pass.isChild && record.eventId);
  const result = new Map<string, FamilyChild[]>();
  if (contacts.length === 0) return result;
  const children = await prisma.rSVP.findMany({
    where: { OR: contacts.map((record) => ({ eventId: record.eventId, pass: { bookingId: record.pass!.bookingId, isChild: true } })) },
    select: { id: true, eventId: true, status: true, guestName: true, pass: { select: { bookingId: true, name: true, sortOrder: true } } },
    orderBy: { pass: { sortOrder: "asc" } },
  });
  for (const record of contacts) {
    const mine = children.filter((child) => child.eventId === record.eventId && child.pass?.bookingId === record.pass!.bookingId);
    if (mine.length > 0) result.set(record.id, mine.map((child) => ({ id: child.id, name: child.pass?.name ?? child.guestName ?? "Child", status: child.status })));
  }
  return result;
}

/** One registration as GuestRow and EditRsvpDialog receive it. */
export function toAttendeeRow(rsvp: AttendeeRecord, origin: string, options: { attendanceAsked?: boolean; checkInDays?: ReadonlyArray<{ date: string; number: number }> | null; passFamilies?: ReadonlyMap<string, FamilyChild[]>; unsubscribed?: ReadonlySet<string>; bouncing?: ReadonlySet<string> } = {}) {
  const address = rsvp.user?.email ?? rsvp.guestEmail;
  const dayNumbers = new Map((options.checkInDays ?? []).map((day) => [day.date, day.number]));
  const isChild = isChildRegistration(rsvp);
  const singleChildren: FamilyChild[] = (rsvp.childRsvps ?? []).map((child) => ({ id: child.id, name: child.guestName ?? "Child", status: child.status }));
  const familyChildren = singleChildren.length > 0 ? singleChildren : options.passFamilies?.get(rsvp.id) ?? [];
  return {
    id: rsvp.id,
    status: rsvp.status,
    createdAt: rsvp.createdAt.toISOString(),
    guestEmail: rsvp.guestEmail,
    guestName: rsvp.guestName,
    user: rsvp.user ? { id: rsvp.user.id, name: rsvp.user.name, email: rsvp.user.email } : null,
    checkedInAt: rsvp.checkedInAt?.toISOString() ?? null,
    /** Per-day check-in events: the days this guest was checked in on. */
    dayCheckIns: (rsvp.dayCheckIns ?? []).map((row) => {
      const date = checkInDayFromDbDate(row.day);
      return { date, number: dayNumbers.get(date) ?? null, checkedInAt: row.checkedInAt.toISOString() };
    }),
    /**
     * The guest's address unsubscribed from this event's emails (or all of the
     * organisation's): broadcasts and other event messages skip them
     * (docs/EMAIL_PREFERENCES.md). Organisers see this marker only, never a
     * token, and cannot subscribe anyone again.
     */
    emailUnsubscribed: options.unsubscribed?.has(normaliseEmailAddress(rsvp.user?.email ?? rsvp.guestEmail ?? "")) ?? false,
    /** An event crew ticket: managed in Guests → Crew, never edited or removed here. */
    isCrew: rsvp.isCrew,
    /** A sponsor staff pass: the sponsor's name. Managed in Event page → Sponsors, never edited or removed here. */
    staffSponsor: rsvp.sponsor?.name ?? null,
    /** A speaker ticket (docs/SPEAKER_PORTAL.md): managed in Event page → Speakers, never edited or removed here. */
    isSpeaker: rsvp.speakerId !== null,
    /** Added at the door by a pass scan (docs/EVENT_GROUPS.md, "Walk-in entry"). */
    isWalkIn: rsvp.isWalkIn,
    /** Mail to this address bounces (docs/EMAIL_BOUNCES.md): a yes or no only, never why or the server's reply. */
    emailBouncing: Boolean(address && options.bouncing?.has(normaliseEmailAddress(address))),
    /** Custom check-in lists this guest is in (never changes entry check-in). */
    listCheckIns: rsvp.checkInListRecords.map((record) => ({
      listName: record.list.archived ? `${record.list.name} (archived)` : record.list.name,
      checkedInAt: record.checkedInAt.toISOString(),
    })),
    ticketUrl: `${origin}/ticket/${rsvp.checkInToken}`,
    // TEAM events: the team this registration belongs to (null when solo).
    team: rsvp.team ? { id: rsvp.team.id, name: rsvp.team.name, isLeader: rsvp.team.leaderRsvpId === rsvp.id } : null,
    // Attendance confirmation badge (null: nothing to show) and the guest's optional note.
    attendance: {
      state: attendanceBadgeState(rsvp, { showNotAsked: options.attendanceAsked ?? false }),
      note: rsvp.attendanceCheck?.note || null,
      respondedAt: rsvp.attendanceCheck?.respondedAt?.toISOString() ?? null,
    },
    rawAnswers: rsvp.answers.map((answer) => ({
      fieldId: answer.fieldId,
      valueText: answer.valueText,
      valueBool: answer.valueBool,
      valueNumber: answer.valueNumber,
      valueDate: answer.valueDate?.toISOString() ?? null,
    })),
    /** A child a parent registered (single event or event group). */
    isChild,
    /** A single-event child's parent, from the snapshot on the child's own row (kept even if the parent's registration goes); a child pass's booking contact. */
    childOf: isChild
      ? rsvp.pass
        ? { name: rsvp.pass.booking.contactName, email: rsvp.pass.booking.contactEmail }
        : { name: rsvp.guardianName?.trim() || rsvp.guardianEmail || "Parent", email: rsvp.guardianEmail }
      : null,
    /** A parent's children registered with them at this event, with their statuses; null outside a family. */
    family: !isChild && familyChildren.length > 0 ? { children: familyChildren } : null,
    /** Event-group pass registrations: the booking's contact (and whether this person is that contact). */
    pass: rsvp.pass ? { contactName: rsvp.pass.booking.contactName, isContact: rsvp.pass.sortOrder === 0, isMinor: rsvp.pass.isMinor } : null,
    answers: (() => {
      if (rsvp.pass) return [...passBookingDetails(rsvp.pass), ...passGroupAnswers(rsvp.pass).map(({ label, value }) => ({ label, value }))];
      const byField: Record<string, { label: string; values: string[] }> = {};
      for (const answer of rsvp.answers) {
        const value =
          answer.valueText ??
          (answer.valueBool != null ? (answer.valueBool ? "Yes" : "No") : null) ??
          (answer.valueNumber != null ? String(answer.valueNumber) : null) ??
          (answer.valueDate != null ? new Date(answer.valueDate).toLocaleDateString() : null);
        if (!value) continue;
        if (!byField[answer.field.id]) byField[answer.field.id] = { label: answer.field.label, values: [] };
        byField[answer.field.id]!.values.push(value);
      }
      const parent = isChild ? childGuardianDetails(rsvp) : [];
      return [...parent, ...Object.values(byField).map((entry) => ({ label: entry.label, value: entry.values.join(", ") }))];
    })(),
  };
}

export type AttendeeRowDto = ReturnType<typeof toAttendeeRow>;
export type AttendeeFilterCounts = Record<AttendeeStatusFilter, number>;
export type AttendeeAttendanceCounts = Record<AttendeeAttendanceFilter, number>;

export type AttendeesPage = {
  rows: AttendeeRowDto[];
  nextCursor: string | null;
  /** Per-chip counts for the whole scope, ignoring search and filters (first page only). */
  counts: AttendeeFilterCounts | null;
  /** Every registration in the scope, ignoring filters (first page only). */
  total: number | null;
  /** Registrations matching the current search, dropdowns and status chip (first page only). */
  matching: number | null;
  /**
   * Attendance reply counts under the current search, dropdowns and status
   * chip (first page of a one-off event only; null otherwise). Null too until
   * someone at the event has been asked, so the filter stays hidden.
   */
  attendanceCounts: AttendeeAttendanceCounts | null;
  /** The event's check-in days when it checks in each day separately; null otherwise. */
  checkInDays: Array<{ date: string; number: number; label: string }> | null;
  /** The day the checked-in chips count, when one applies. */
  day: string | null;
};

const EMPTY_PAGE: AttendeesPage = { rows: [], nextCursor: null, counts: null, total: null, matching: null, attendanceCounts: null, checkInDays: null, day: null };

/** A one-off event's check-in days when it has per-day check-in, else null. */
export async function attendeeCheckInDays(scope: AttendeeScope): Promise<AttendeesPage["checkInDays"]> {
  if (scope.kind !== "event") return null;
  const event = await prisma.event.findFirst({
    where: { id: scope.eventId, organisationId: scope.organisationId },
    select: { dailyCheckIn: true, startDateTime: true, endDateTime: true, timezone: true, checkInDayStartMinute: true },
  });
  return event?.dailyCheckIn ? eventCheckInDays(event).map((day) => ({ date: day.date, number: day.number, label: day.label })) : null;
}

/** The chip counts: one grouped count by status plus the checked-in counts, under the given condition. */
export async function countAttendeeFilters(base: Prisma.RSVPWhereInput, day: string | null = null): Promise<AttendeeFilterCounts> {
  const [groups, checkedIn, notCheckedIn] = await Promise.all([
    prisma.rSVP.groupBy({ by: ["status"], where: base, _count: { _all: true } }),
    prisma.rSVP.count({ where: { AND: [base, attendeeStatusWhere("checkedIn", day)] } }),
    prisma.rSVP.count({ where: { AND: [base, attendeeStatusWhere("notCheckedIn", day)] } }),
  ]);
  const of = (status: string) => groups.find((group) => group.status === status)?._count._all ?? 0;
  const counts = Object.fromEntries(ATTENDEE_STATUS_FILTERS.map((filter) => [filter, 0])) as AttendeeFilterCounts;
  counts.all = groups.reduce((sum, group) => sum + group._count._all, 0);
  counts.going = of("CONFIRMED");
  counts.waitlist = of("WAITLISTED");
  counts.approve = of("PENDING_APPROVAL");
  counts.declined = of("REJECTED");
  counts.checkedIn = checkedIn;
  counts.notCheckedIn = notCheckedIn;
  return counts;
}

/** Attendance reply counts: one count per filter under the same condition. */
export async function countAttendanceFilters(base: Prisma.RSVPWhereInput): Promise<AttendeeAttendanceCounts> {
  const entries = await Promise.all(
    ATTENDEE_ATTENDANCE_FILTERS.map(async (filter) => [filter, await prisma.rSVP.count({ where: { AND: [base, attendeeAttendanceWhere(filter)] } })] as const),
  );
  return Object.fromEntries(entries) as AttendeeAttendanceCounts;
}

/** Whether anyone registered for this one-off event has been asked to confirm attendance. */
async function attendanceAskedFor(scope: AttendeeScope): Promise<boolean> {
  if (scope.kind !== "event") return false;
  const any = await prisma.attendanceCheck.findFirst({ where: { eventId: scope.eventId, event: { organisationId: scope.organisationId } }, select: { id: true } });
  return any != null;
}

/**
 * One page of the People list for a validated view. The first page (no
 * cursor) also carries the chip counts (always the whole event or date, so
 * they never shrink with the search or dropdowns), the unfiltered total and
 * how many registrations match the view; "Load more" pages skip those queries. A malformed view or cursor returns an empty page.
 */
export async function listAttendeesPage(scope: AttendeeScope, input: unknown, options: { origin: string; teamMode: boolean }): Promise<AttendeesPage> {
  const parsed = attendeeListViewSchema.safeParse(input ?? {});
  if (!parsed.success) return EMPTY_PAGE;
  const view = parsed.data;
  const after = attendeeCursorWhere(view.cursor);
  if (!after) return EMPTY_PAGE;
  const base = attendeeBaseWhere(scope, view, { teamMode: options.teamMode });
  const firstPage = !view.cursor;
  const [attendanceAsked, checkInDays] = await Promise.all([attendanceAskedFor(scope), attendeeCheckInDays(scope)]);
  const day = attendeeCheckInDay(view.day, checkInDays?.map((entry) => entry.date) ?? null);
  // The attendance counts describe every other filter (status chip included) but not their own dropdown.
  const attendanceBase = { AND: [attendeeBaseWhere(scope, { ...view, attendance: "all" }, { teamMode: options.teamMode }), attendeeStatusWhere(view.status, day)] };
  const viewWhere = { AND: [base, attendeeStatusWhere(view.status, day)] };
  const [records, counts, matching, attendanceCounts] = await Promise.all([
    prisma.rSVP.findMany({
      where: { AND: [viewWhere, after] },
      include: checkInDays ? attendeeIncludeWithDays : attendeeIncludeBase,
      orderBy: ATTENDEE_ORDER,
      take: ATTENDEES_PAGE_SIZE + 1,
    }),
    firstPage ? countAttendeeFilters(attendeeScopeWhere(scope), day) : Promise.resolve(null),
    firstPage ? prisma.rSVP.count({ where: viewWhere }) : Promise.resolve(null),
    firstPage && attendanceAsked ? countAttendanceFilters(attendanceBase) : Promise.resolve(null),
  ]);
  const page = records.slice(0, ATTENDEES_PAGE_SIZE);
  const last = page[page.length - 1];
  const [passFamilies, unsubscribed] = await Promise.all([passFamilyChildren(page), unsubscribedOnPage(scope, page)]);
  // The "Email bouncing" marker; a lookup failure only hides the marker.
  const bouncing = await bouncingAddresses(prisma, page.flatMap((record) => {
    const address = record.user?.email ?? record.guestEmail;
    return address ? [address] : [];
  })).catch(() => new Set<string>());
  return {
    rows: page.map((record) => toAttendeeRow(record, options.origin, { attendanceAsked, checkInDays, passFamilies, unsubscribed, bouncing })),
    nextCursor: records.length > ATTENDEES_PAGE_SIZE && last ? encodeTimeCursor({ at: last.createdAt, id: last.id }) : null,
    counts,
    total: counts?.all ?? null,
    matching,
    attendanceCounts,
    checkInDays,
    day,
  };
}

/**
 * The addresses on a page that unsubscribed from the event's emails, for the
 * "Unsubscribed from event emails" marker. One-off events only: series
 * occurrences have no event messages to stop.
 */
async function unsubscribedOnPage(scope: AttendeeScope, records: readonly AttendeeRecord[]): Promise<Set<string>> {
  if (scope.kind !== "event" || records.length === 0) return new Set();
  return optedOutAddresses(prisma, {
    organisationId: scope.organisationId,
    eventId: scope.eventId,
    category: "event_messages",
    addresses: records.map((record) => record.user?.email ?? record.guestEmail ?? "").filter(Boolean),
  });
}

/** The first, unfiltered page for the event dashboard (registration managers only). */
export const loadAttendeesFirstPage = cache(async (ctx: EventDashboardContext): Promise<AttendeesPage> =>
  listAttendeesPage(
    { kind: "event", eventId: ctx.event.id, organisationId: ctx.organisation.id },
    {},
    { origin: ctx.origin, teamMode: ctx.event.registrationMode === "TEAM" },
  ),
);

/** Question types whose answers are fixed options, filterable in Guests · People. */
const CHOICE_TYPES = ["SELECT", "MULTI_SELECT", "RADIO"] as const;

/**
 * The event's group choice questions (docs/EVENT_GROUPS.md), for the People
 * list's answer filter: empty for events outside a group. Registration
 * managers only; the group is re-checked against the organisation.
 */
export const loadGroupChoiceQuestions = cache(async (ctx: EventDashboardContext): Promise<Array<{ id: string; label: string; options: string[] }>> => {
  if (!ctx.event.eventGroupId) return [];
  const fields = await prisma.eventGroupField.findMany({
    where: { groupId: ctx.event.eventGroupId, group: { organisationId: ctx.organisation.id }, type: { in: [...CHOICE_TYPES] } },
    orderBy: { sortOrder: "asc" },
    select: { id: true, label: true, options: true },
  });
  return fields
    .map((field) => ({ id: field.id, label: field.label, options: Array.isArray(field.options) ? field.options.filter((value): value is string => typeof value === "string" && value.length > 0) : [] }))
    .filter((field) => field.options.length > 0);
});
