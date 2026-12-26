import "server-only";

import { Prisma, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { z } from "@/lib/zod";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { enqueueGuestDataLink } from "@/lib/accountLifecycleMail";
import { isAnonymisedEmail } from "@/lib/personalData/placeholder";
import { anonymiseBookings, anonymiseRegistrations } from "@/lib/personalData/run";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { cancelWholeBookingById } from "@/lib/core/groupPasses";
import { groupEnd } from "@/lib/core/groupPersonalData";
import { maskEmailAddress } from "@/lib/email/accountLifecycle";
import {
  GUEST_DATA_LINK_INVALID,
  GUEST_DATA_LINK_TTL_MS,
  GUEST_DATA_LIST_LIMIT,
  GUEST_DATA_PREFIX,
  GUEST_DATA_REQUEST_REPLY,
  GUEST_DATA_RESEND_MS,
  generateGuestDataToken,
  guestAttendeeKey,
  guestBookingAction,
  guestDataIdentifier,
  guestDataPath,
  guestRegistrationAction,
  hashGuestDataToken,
  isGuestDataTokenShape,
  normaliseGuestAddress,
  type GuestBookingAction,
  type GuestRegistrationAction,
} from "@/lib/guestData/rules";

/*
 * Guests' data requests (roadmap 2.2, "Guests without an account";
 * docs/ACCOUNT_DELETION.md#guests-without-an-account). Shared by the /my-data
 * Server Actions and pages; rate limits belong to the actions.
 *
 * - The request form gives one answer for every valid address. A link is
 *   queued only when the address has registrations or bookings made without
 *   an account, and at most once per GUEST_DATA_RESEND_MS.
 * - Proving the mailbox (opening the emailed link) is the only credential. It
 *   reaches only rows made with that address while signed out: guest
 *   registrations (attendee key `guest:<address>`, no account) and
 *   event-group bookings whose contact is that address (no account).
 *   Registrations tied to an account are managed by signing in.
 * - The link is 256 random bits, stored only as its SHA-256 digest in
 *   VerificationToken (`guest-data:<address>`), valid for one hour and never
 *   logged, audited or returned in an error. Several unexpired links may
 *   exist at once, so asking again never stops an earlier link working.
 * - Opening the page changes nothing (mail scanners follow links). Cancelling
 *   goes through lib/core/rsvpCancel.ts like the ticket page's Cancel;
 *   removing details goes through the personal data registry like account
 *   deletion, under the same lock order.
 */

type Client = Prisma.TransactionClient | typeof prisma;

export const guestDataRequestSchema = z.object({ email: z.string().trim().email("Enter a valid email address.").max(254) }).strict();
const registrationInputSchema = z.object({ rsvpId: z.string().trim().min(1).max(64) }).strict();
const bookingInputSchema = z.object({ bookingId: z.string().trim().min(1).max(64) }).strict();
const removeInputSchema = z
  .object({
    rsvpIds: z.array(z.string().trim().min(1).max(64)).max(GUEST_DATA_LIST_LIMIT).default([]),
    bookingIds: z.array(z.string().trim().min(1).max(64)).max(GUEST_DATA_LIST_LIMIT).default([]),
  })
  .strict()
  .refine((value) => value.rsvpIds.length + value.bookingIds.length > 0);

const LONG_TRANSACTION = { timeout: 60_000, maxWait: 10_000 } as const;

function appBaseUrl() {
  return (process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
}

/**
 * Registrations made without an account with this address (children ride
 * with their parent's), and sponsor staff passes and speaker tickets issued
 * to it (attendee keys `sponsor:<sponsorId>:<address>` and
 * `speaker:<speakerId>`, guestEmail the address, never an account or a
 * child; lib/sponsorStaff.ts, docs/SPEAKER_PORTAL.md). Anonymised rows match
 * none of them.
 */
function guestRegistrationsWhere(address: string): Prisma.RSVPWhereInput {
  const normalised = normaliseGuestAddress(address);
  return {
    userId: null,
    guardianRsvpId: null,
    OR: [{ attendeeKey: guestAttendeeKey(normalised) }, { sponsorId: { not: null }, guestEmail: normalised }, { speakerId: { not: null }, guestEmail: normalised }],
  };
}

/** Event-group bookings made without an account with this contact address. */
function guestBookingsWhere(address: string): Prisma.PassBookingWhereInput {
  return { contactEmail: normaliseGuestAddress(address), userId: null };
}

async function hasGuestRecords(client: Client, address: string): Promise<boolean> {
  const [registration, booking] = await Promise.all([
    client.rSVP.findFirst({ where: guestRegistrationsWhere(address), select: { id: true } }),
    client.passBooking.findFirst({ where: guestBookingsWhere(address), select: { id: true } }),
  ]);
  return Boolean(registration || booking);
}

/* ---------- Asking for a link ---------- */

/**
 * The /my-data form. The same answer whether or not the address has
 * registrations, was sent a link a moment ago, or is new.
 */
export async function requestGuestDataLink(input: unknown, now: Date = new Date()): Promise<ActionResult<{ message: string }>> {
  const parsed = guestDataRequestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Enter a valid email address." };
  const reply = { ok: true as const, data: { message: GUEST_DATA_REQUEST_REPLY } };
  const address = normaliseGuestAddress(parsed.data.email);
  // A placeholder left by anonymising can never receive mail.
  if (isAnonymisedEmail(address)) return reply;
  if (!(await hasGuestRecords(prisma, address))) return reply;

  const identifier = guestDataIdentifier(address);
  const token = generateGuestDataToken();
  const expiresAt = new Date(now.getTime() + GUEST_DATA_LINK_TTL_MS);
  await prisma.$transaction(async (tx) => {
    // One request per address at a time, so two at once send one email.
    await tx.$queryRaw`SELECT 1 AS "locked" FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`yuyu:guest-data:${identifier}`}, 0))) AS "lock"`;
    await tx.verificationToken.deleteMany({ where: { identifier, expires: { lte: now } } });
    // A link sent in the last few minutes still works: send nothing new.
    const recent = await tx.verificationToken.findFirst({ where: { identifier, expires: { gt: new Date(expiresAt.getTime() - GUEST_DATA_RESEND_MS) } }, select: { expires: true } });
    if (recent) return;
    await tx.verificationToken.create({ data: { identifier, token: token.hash, expires: expiresAt } });
    await enqueueGuestDataLink(tx, { to: address, linkUrl: `${appBaseUrl()}${guestDataPath(token.raw)}`, expiresAt: expiresAt.toISOString() });
    // No address and no link in the audit row: only that a link went out.
    await recordAuditEvent({ action: "GUEST_DATA_LINK_SENT", client: tx });
  });
  return reply;
}

/* ---------- The linked page ---------- */

type GuestDataLink = { address: string; expiresAt: Date };

async function resolveLink(rawToken: unknown, now: Date): Promise<GuestDataLink | null> {
  if (!isGuestDataTokenShape(rawToken)) return null;
  const row = await prisma.verificationToken.findUnique({ where: { token: hashGuestDataToken(rawToken) }, select: { identifier: true, expires: true } });
  if (!row || !row.identifier.startsWith(GUEST_DATA_PREFIX) || row.expires <= now) return null;
  return { address: row.identifier.slice(GUEST_DATA_PREFIX.length), expiresAt: row.expires };
}

export type GuestRegistrationItem = {
  id: string;
  title: string;
  organisationName: string;
  startsAt: string;
  endsAt: string;
  timezone: string;
  status: RsvpStatus;
  checkedIn: boolean;
  /** Children registered with this registration; cancelling or removing it includes them. */
  children: string[];
  action: GuestRegistrationAction;
};

export type GuestBookingItem = {
  id: string;
  title: string;
  organisationName: string;
  startsAt: string;
  endsAt: string;
  timezone: string;
  people: number;
  /** Event registrations still held by the booking's passes. */
  registrations: number;
  action: GuestBookingAction;
};

export type GuestDataView = {
  /** The address masked (`p•••@example.org`): the page never shows it whole. */
  maskedAddress: string;
  expiresAt: string;
  registrations: GuestRegistrationItem[];
  bookings: GuestBookingItem[];
};

const registrationSelect = {
  id: true,
  status: true,
  checkedInAt: true,
  isCrew: true,
  sponsorId: true,
  speakerId: true,
  event: { select: { title: true, startDateTime: true, endDateTime: true, timezone: true, organisation: { select: { name: true } } } },
  eventInstance: { select: { startDateTime: true, endDateTime: true, series: { select: { title: true, timezone: true, organisation: { select: { name: true } } } } } },
  // Declined children stay when the parent cancels (lib/core/rsvpCancel.ts), as on the ticket page.
  childRsvps: { where: { status: { not: RsvpStatus.REJECTED } }, select: { guestName: true }, orderBy: { attendeeKey: "asc" } },
} satisfies Prisma.RSVPSelect;

type RegistrationRow = Prisma.RSVPGetPayload<{ select: typeof registrationSelect }>;

function registrationEnd(row: { event: { endDateTime: Date } | null; eventInstance: { endDateTime: Date } | null }): Date | null {
  return row.event?.endDateTime ?? row.eventInstance?.endDateTime ?? null;
}

function toRegistrationItem(row: RegistrationRow, now: Date): GuestRegistrationItem | null {
  const endsAt = registrationEnd(row);
  const startsAt = row.event?.startDateTime ?? row.eventInstance?.startDateTime;
  if (!endsAt || !startsAt) return null;
  return {
    id: row.id,
    title: row.event?.title ?? row.eventInstance?.series.title ?? "",
    organisationName: row.event?.organisation.name ?? row.eventInstance?.series.organisation.name ?? "",
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    timezone: row.event?.timezone ?? row.eventInstance?.series.timezone ?? "UTC",
    status: row.status,
    checkedIn: Boolean(row.checkedInAt),
    children: row.childRsvps.map((child) => child.guestName?.trim() || "A child"),
    action: guestRegistrationAction({ status: row.status, checkedInAt: row.checkedInAt, isCrew: row.isCrew, sponsorStaff: row.sponsorId !== null, speakerTicket: row.speakerId !== null, endsAt }, now),
  };
}

/** When each group is over: its own end, or its last event's end if later (lib/core/groupPersonalData.ts `groupEnd`). */
async function groupEnds(client: Client, groups: ReadonlyArray<{ id: string; endDateTime: Date }>): Promise<Map<string, Date>> {
  const ends = new Map(groups.map((group) => [group.id, group.endDateTime]));
  if (groups.length === 0) return ends;
  const lastEvents = await client.event.groupBy({ by: ["eventGroupId"], where: { eventGroupId: { in: groups.map((group) => group.id) } }, _max: { endDateTime: true } });
  for (const row of lastEvents) {
    const current = row.eventGroupId ? ends.get(row.eventGroupId) : undefined;
    const last = row._max.endDateTime;
    if (row.eventGroupId && current && last && last > current) ends.set(row.eventGroupId, last);
  }
  return ends;
}

/** What /my-data/:token shows, or null for a link that does not work. */
export async function loadGuestDataView(rawToken: unknown, now: Date = new Date()): Promise<GuestDataView | null> {
  const link = await resolveLink(rawToken, now);
  if (!link) return null;
  const [registrationRows, bookingRows] = await Promise.all([
    prisma.rSVP.findMany({ where: guestRegistrationsWhere(link.address), select: registrationSelect, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: GUEST_DATA_LIST_LIMIT }),
    prisma.passBooking.findMany({
      where: guestBookingsWhere(link.address),
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: GUEST_DATA_LIST_LIMIT,
      select: {
        id: true,
        eventGroup: { select: { id: true, title: true, startDateTime: true, endDateTime: true, timezone: true, organisation: { select: { name: true } } } },
        _count: { select: { passes: true } },
        passes: { select: { _count: { select: { rsvps: true } } } },
      },
    }),
  ]);
  const ends = await groupEnds(prisma, bookingRows.map((row) => row.eventGroup));
  return {
    maskedAddress: maskEmailAddress(link.address),
    expiresAt: link.expiresAt.toISOString(),
    registrations: registrationRows.flatMap((row) => toRegistrationItem(row, now) ?? []),
    bookings: bookingRows.map((row) => {
      const endsAt = ends.get(row.eventGroup.id) ?? row.eventGroup.endDateTime;
      return {
        id: row.id,
        title: row.eventGroup.title,
        organisationName: row.eventGroup.organisation.name,
        startsAt: row.eventGroup.startDateTime.toISOString(),
        endsAt: endsAt.toISOString(),
        timezone: row.eventGroup.timezone,
        people: row._count.passes,
        registrations: row.passes.reduce((sum, pass) => sum + pass._count.rsvps, 0),
        action: guestBookingAction(endsAt, now),
      };
    }),
  };
}

/* ---------- Cancelling ---------- */

const NOT_FOUND = "This registration is no longer on your list. Reload the page.";

const ACTION_REFUSALS: Record<Exclude<GuestRegistrationAction, "cancel">, string> = {
  remove: "This event has ended, so the registration can't be cancelled. You can remove your details from it instead.",
  crew: "You're on this event's crew. Ask the organisers to remove you from the crew.",
  staff_pass: "This is a staff pass from one of the event's sponsors. Ask the sponsor or the organisers to remove it. You can remove your details once the event has ended.",
  speaker_ticket: "This is a speaker ticket. Ask the organisers if you can no longer speak. You can remove your details once the event has ended.",
  declined: "The organisers declined this registration, so it can't be cancelled here. Ask them if you want it removed.",
  checked_in: "You've already checked in, so this registration can't be cancelled. You can remove your details once the event has ended.",
};

/** Cancel one upcoming registration made with the link's address, like the ticket page's Cancel. */
export async function cancelGuestRegistration(rawToken: unknown, input: unknown, now: Date = new Date()): Promise<ActionResult<{ cancelled: true; children?: number }>> {
  const link = await resolveLink(rawToken, now);
  if (!link) return { ok: false, error: GUEST_DATA_LINK_INVALID };
  const parsed = registrationInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: NOT_FOUND };
  const row = await prisma.rSVP.findFirst({
    where: { id: parsed.data.rsvpId, ...guestRegistrationsWhere(link.address) },
    select: { checkInToken: true, status: true, checkedInAt: true, isCrew: true, sponsorId: true, speakerId: true, event: { select: { endDateTime: true } }, eventInstance: { select: { endDateTime: true } } },
  });
  const endsAt = row ? registrationEnd(row) : null;
  if (!row || !endsAt) return { ok: false, error: NOT_FOUND };
  const action = guestRegistrationAction({ status: row.status, checkedInAt: row.checkedInAt, isCrew: row.isCrew, sponsorStaff: row.sponsorId !== null, speakerTicket: row.speakerId !== null, endsAt }, now);
  if (action !== "cancel") return { ok: false, error: ACTION_REFUSALS[action] };
  // The page listed the children and the person confirmed the whole family.
  const result = await cancelRsvpForUser(null, { checkInToken: row.checkInToken, withChildren: true }, { callerRateLimited: true });
  if (!result.ok) return { ok: false, error: result.error === "RSVP not found." ? NOT_FOUND : result.error };
  return result;
}

/** Cancel every registration of an event-group booking made with the link's address, while the group runs. */
export async function cancelGuestBooking(rawToken: unknown, input: unknown, now: Date = new Date()): Promise<ActionResult<{ cancelled: number; kept: string[] }>> {
  const link = await resolveLink(rawToken, now);
  if (!link) return { ok: false, error: GUEST_DATA_LINK_INVALID };
  const parsed = bookingInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: NOT_FOUND };
  const booking = await prisma.passBooking.findFirst({
    where: { id: parsed.data.bookingId, ...guestBookingsWhere(link.address) },
    select: { id: true, eventGroup: { select: { id: true, organisationId: true } } },
  });
  if (!booking) return { ok: false, error: NOT_FOUND };
  const end = await groupEnd(prisma, booking.eventGroup.organisationId, booking.eventGroup.id);
  if (!end || guestBookingAction(end.endsAt, now) !== "cancel") return { ok: false, error: "This event group has ended, so the booking can't be cancelled. You can remove your details from it instead." };
  const result = await cancelWholeBookingById(booking.id);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, data: result.data };
}

/* ---------- Removing details ---------- */

/**
 * Remove the person from registrations and bookings whose events have
 * ended: each row stays for the event's numbers, anonymised through the
 * personal data registry (name "Deleted person", a placeholder address that
 * never receives mail, answers deleted), as account deletion does. Rows that
 * are not the address's, not ended or already removed are skipped.
 *
 * One transaction locks the event groups, then the events, then the series
 * dates involved (id order each, AGENTS.md lock order) and re-checks
 * ownership and end times under those locks, so an organiser moving an end
 * date or another request removing the same rows cannot interleave.
 */
export async function removeGuestDetails(rawToken: unknown, input: unknown, now: Date = new Date()): Promise<ActionResult<{ registrations: number; bookings: number }>> {
  const link = await resolveLink(rawToken, now);
  if (!link) return { ok: false, error: GUEST_DATA_LINK_INVALID };
  const parsed = removeInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: NOT_FOUND };
  const rsvpIds = [...new Set(parsed.data.rsvpIds)];
  const bookingIds = [...new Set(parsed.data.bookingIds)];

  const outcome = await prisma.$transaction(async (tx) => {
    const [candidateBookings, candidateRsvps] = await Promise.all([
      bookingIds.length > 0
        ? tx.passBooking.findMany({ where: { id: { in: bookingIds }, ...guestBookingsWhere(link.address) }, select: { id: true, eventGroupId: true } })
        : Promise.resolve([]),
      rsvpIds.length > 0 ? tx.rSVP.findMany({ where: { id: { in: rsvpIds }, ...guestRegistrationsWhere(link.address) }, select: { id: true } }) : Promise.resolve([]),
    ]);
    if (candidateRsvps.length + candidateBookings.length === 0) return { registrations: [], bookings: [] };
    const groupIds = [...new Set(candidateBookings.map((booking) => booking.eventGroupId))].sort();
    if (groupIds.length > 0) await tx.$queryRaw`SELECT "id" FROM "EventGroup" WHERE "id" = ANY(${groupIds}::text[]) ORDER BY "id" FOR UPDATE`;
    // The events of the chosen registrations and of the bookings' passes, then their series dates.
    const touched = await tx.rSVP.findMany({
      where: { OR: [...(candidateRsvps.length > 0 ? [{ id: { in: candidateRsvps.map((row) => row.id) } }] : []), ...(candidateBookings.length > 0 ? [{ pass: { bookingId: { in: candidateBookings.map((row) => row.id) } } }] : [])] },
      select: { eventId: true, eventInstanceId: true },
    });
    // Every event of the groups too, so a group's end (its last event) cannot move under us.
    const groupEvents = groupIds.length > 0 ? await tx.event.findMany({ where: { eventGroupId: { in: groupIds } }, select: { id: true } }) : [];
    const eventIds = [...new Set([...touched.flatMap((row) => (row.eventId ? [row.eventId] : [])), ...groupEvents.map((event) => event.id)])].sort();
    if (eventIds.length > 0) await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ANY(${eventIds}::text[]) ORDER BY "id" FOR UPDATE`;
    const instanceIds = [...new Set(touched.flatMap((row) => (row.eventInstanceId ? [row.eventInstanceId] : [])))].sort();
    if (instanceIds.length > 0) await tx.$queryRaw`SELECT "id" FROM "EventInstance" WHERE "id" = ANY(${instanceIds}::text[]) ORDER BY "id" FOR UPDATE`;

    // Re-read under the locks: still this address's, and ended.
    const [rsvps, bookings] = await Promise.all([
      candidateRsvps.length > 0
        ? tx.rSVP.findMany({
            where: { id: { in: candidateRsvps.map((row) => row.id) }, ...guestRegistrationsWhere(link.address) },
            select: { id: true, event: { select: { endDateTime: true, organisationId: true } }, eventInstance: { select: { endDateTime: true, series: { select: { organisationId: true } } } } },
          })
        : Promise.resolve([]),
      candidateBookings.length > 0
        ? tx.passBooking.findMany({ where: { id: { in: candidateBookings.map((row) => row.id) }, ...guestBookingsWhere(link.address) }, select: { id: true, eventGroup: { select: { id: true, endDateTime: true, organisationId: true } } } })
        : Promise.resolve([]),
    ]);
    const endedRsvps = rsvps.filter((row) => {
      const endsAt = registrationEnd(row);
      return endsAt !== null && endsAt.getTime() <= now.getTime();
    });
    const ends = await groupEnds(tx, bookings.map((row) => row.eventGroup));
    const endedBookings = bookings.filter((row) => (ends.get(row.eventGroup.id) ?? row.eventGroup.endDateTime).getTime() <= now.getTime());

    await anonymiseBookings(tx, endedBookings.map((row) => row.id), now);
    await anonymiseRegistrations(tx, endedRsvps.map((row) => row.id), now);

    // Counts per organisation; never a name or address.
    const perOrganisation = new Map<string, { registrations: number; bookings: number }>();
    const bump = (organisationId: string | undefined, key: "registrations" | "bookings") => {
      if (!organisationId) return;
      const counts = perOrganisation.get(organisationId) ?? { registrations: 0, bookings: 0 };
      counts[key] += 1;
      perOrganisation.set(organisationId, counts);
    };
    for (const row of endedRsvps) bump(row.event?.organisationId ?? row.eventInstance?.series.organisationId, "registrations");
    for (const row of endedBookings) bump(row.eventGroup.organisationId, "bookings");
    for (const [organisationId, counts] of perOrganisation) {
      await recordAuditEvent({ action: "GUEST_DATA_REMOVED", organisationId, metadata: { source: "guest_link", ...counts }, client: tx });
    }
    return { registrations: endedRsvps, bookings: endedBookings };
  }, LONG_TRANSACTION);

  if (outcome.registrations.length + outcome.bookings.length === 0) {
    return { ok: false, error: "Nothing was removed. Details can be removed only from registrations for events that have ended. Reload the page to see your list." };
  }
  return { ok: true, data: { registrations: outcome.registrations.length, bookings: outcome.bookings.length } };
}
