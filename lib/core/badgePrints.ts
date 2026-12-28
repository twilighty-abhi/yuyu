import "server-only";

import { EventPermission, Prisma, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { canAccessEvent, canViewEventDashboard } from "@/lib/eventAccess";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { attendeeLabel } from "@/lib/core/checkin";
import { badgeQrValue } from "@/lib/core/passScan";
import { getCheckInDetails, getRegistrationDetails, type CheckInDetail, type RegistrationDetail } from "@/lib/checkInDetails";
import {
  BADGE_PRINT_BATCH_SIZE,
  BADGE_PRINT_HISTORY_ROWS,
  badgePrintRunIsOpen,
  createBadgePrintRunSchema,
  loadBadgePrintBatchSchema,
  MAX_BADGES_PER_RUN,
  sortBadgeRows,
  type BadgePrintFilter,
  type BadgePrintLayout,
  type BadgePrintSort,
} from "@/lib/badgePrint";

/*
 * Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"; roadmap 5.2,
 * steps 2 to 4). Anyone who can run the check-in desk (organisation
 * OWNER/ADMIN or the event's `CHECK_IN` grant) can print the event's badges
 * in bulk, as they can already print one at a time.
 *
 * A badge carries the person's check-in QR, which is their ticket: a bearer
 * value. So:
 * - the Print badges page lists names, teams and states, never a QR value
 *   (a guest who gave no name is listed by email, as at the desk);
 * - starting a print run (`createBadgePrintRunForUser`) records who printed
 *   whose badges in `BadgePrint`/`BadgePrintItem` and audits it with counts
 *   and filter names only (`BADGES_PRINTED`);
 * - the browser then fetches the run's badges, QR values included, in
 *   batches of 200 (`loadBadgePrintBatchForUser`), only for the person who
 *   started the run, only while they still have check-in access, and only
 *   for 24 hours. Nothing is stored as a file, emailed or put in a URL.
 */

type Fail = { ok: false; error: string };
const fail = (error: string): Fail => ({ ok: false, error });

const ACTIVE_STATUSES: RsvpStatus[] = [RsvpStatus.CONFIRMED, RsvpStatus.WAITLISTED, RsvpStatus.PENDING_APPROVAL];

export const BADGE_PRINT_NO_MATCH_MESSAGE = "No one matches these filters.";
export const BADGE_PRINT_RUN_CLOSED_MESSAGE = "This print run has closed. Use Print again to start a new one.";
export const BADGE_PRINT_RUN_NOT_FOUND_MESSAGE = "This print run was not found.";
export const BADGE_PRINT_REGISTRATIONS_CHANGED_MESSAGE = "Some registrations changed while the print run started. Try again.";

type BadgePrintEvent = { id: string; title: string; organisationId: string };
type Access = { ok: true; organisation: { id: string; name: string }; event: BadgePrintEvent } | Fail;

/**
 * The organisation and event for a desk operator: the organisation's own
 * event, and `CHECK_IN` on it. Someone who cannot see the event at all gets
 * the same answer as a missing one.
 */
async function resolveDeskAccess(actorUserId: string, organisationSlug: string, eventId: string): Promise<Access> {
  const organisation = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true, name: true } });
  if (!organisation) return fail("Event not found.");
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId: organisation.id }, select: { id: true, title: true, organisationId: true } });
  if (!event) return fail("Event not found.");
  if (!(await canAccessEvent({ userId: actorUserId, organisationId: organisation.id, eventId: event.id, permission: EventPermission.CHECK_IN }))) {
    if (!(await canViewEventDashboard({ userId: actorUserId, organisationId: organisation.id, eventId: event.id }))) return fail("Event not found.");
    return fail("You do not have permission to print badges for this event.");
  }
  return { ok: true, organisation, event };
}

/* ---------- Who matches ---------- */

/** One row of the Print badges page: no QR value or answer (the name falls back to the email, as at the desk). */
export type BadgeCandidate = {
  rsvpId: string;
  displayName: string;
  teamName: string | null;
  status: RsvpStatus;
  isCrew: boolean;
  checkedIn: boolean;
  registeredAt: Date;
  /** Print runs this registration was in, and the latest one's time. */
  timesPrinted: number;
  lastPrintedAt: Date | null;
};

function candidateWhere(eventId: string, filter: BadgePrintFilter): Prisma.RSVPWhereInput {
  return {
    eventId,
    status: filter.status === "ACTIVE" ? { in: ACTIVE_STATUSES } : filter.status,
    ...(filter.crew === "crew" ? { isCrew: true } : filter.crew === "guests" ? { isCrew: false } : {}),
    // Per-day check-in events: checked in on any day (RSVP.checkedInAt is the earliest).
    ...(filter.checkedIn === "yes" ? { checkedInAt: { not: null } } : filter.checkedIn === "no" ? { checkedInAt: null } : {}),
    ...(filter.teamId ? { teamId: filter.teamId } : {}),
    ...(filter.list
      ? { checkInListRecords: filter.list.state === "in" ? { some: { listId: filter.list.id } } : { none: { listId: filter.list.id } } }
      : {}),
    // A registration's print items all belong to its own event's runs.
    ...(filter.printed === "notPrinted" ? { badgePrintItems: { none: {} } } : filter.printed === "printed" ? { badgePrintItems: { some: {} } } : {}),
  };
}

/**
 * Everyone who matches, in print order. The event must already be
 * authorised (the page's guard, or `resolveDeskAccess`). A team or list
 * from another event matches no one; the run refuses it outright.
 */
export async function findBadgeCandidates(eventId: string, filter: BadgePrintFilter, sort: BadgePrintSort): Promise<BadgeCandidate[]> {
  const [rows, printed] = await Promise.all([
    prisma.rSVP.findMany({
      where: candidateWhere(eventId, filter),
      select: {
        id: true,
        guestName: true,
        guestEmail: true,
        status: true,
        isCrew: true,
        checkedInAt: true,
        createdAt: true,
        user: { select: { name: true, email: true } },
        team: { select: { name: true } },
      },
    }),
    prisma.$queryRaw<Array<{ rsvpId: string; times: number; lastPrintedAt: Date }>>`
      SELECT bi."rsvpId", COUNT(*)::int AS "times", MAX(bp."createdAt") AS "lastPrintedAt"
      FROM "BadgePrintItem" bi
      JOIN "BadgePrint" bp ON bp."id" = bi."badgePrintId"
      WHERE bp."eventId" = ${eventId}
      GROUP BY bi."rsvpId"`,
  ]);
  const printedById = new Map(printed.map((row) => [row.rsvpId, row]));
  return sortBadgeRows(
    rows.map((row) => {
      const history = printedById.get(row.id);
      return {
        rsvpId: row.id,
        displayName: attendeeLabel(row),
        teamName: row.team?.name ?? null,
        status: row.status,
        isCrew: row.isCrew,
        checkedIn: row.checkedInAt !== null,
        registeredAt: row.createdAt,
        timesPrinted: history?.times ?? 0,
        lastPrintedAt: history?.lastPrintedAt ?? null,
      };
    }),
    sort,
  );
}

/* ---------- Print history ---------- */

export type BadgePrintRunSummary = {
  id: string;
  createdAt: Date;
  badgeCount: number;
  layout: BadgePrintLayout;
  sort: BadgePrintSort;
  /** The printer's name (or email); null once their account is deleted. */
  printedBy: string | null;
  /** Started by the person looking. */
  mine: boolean;
  /** Its batches can still be fetched by the person looking. */
  open: boolean;
};

/** The event's latest print runs. The event must already be authorised. */
export async function listBadgePrintRuns(eventId: string, viewerUserId: string, now = new Date()): Promise<BadgePrintRunSummary[]> {
  const runs = await prisma.badgePrint.findMany({
    where: { eventId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: BADGE_PRINT_HISTORY_ROWS,
    select: { id: true, createdAt: true, badgeCount: true, layout: true, sort: true, printedByUserId: true, printedBy: { select: { name: true, email: true } } },
  });
  return runs.map((run) => {
    const mine = run.printedByUserId === viewerUserId;
    return {
      id: run.id,
      createdAt: run.createdAt,
      badgeCount: run.badgeCount,
      layout: run.layout as BadgePrintLayout,
      sort: run.sort as BadgePrintSort,
      printedBy: run.printedBy ? (run.printedBy.name?.trim() || run.printedBy.email || null) : null,
      mine,
      open: mine && badgePrintRunIsOpen(run.createdAt, now),
    };
  });
}

/* ---------- The Team filter's options ---------- */

/** Teams offered in the Team filter; larger events can still sort by team. */
export const BADGE_PRINT_TEAM_OPTIONS = 500;

/**
 * The teams the Team filter offers (the first `limit` by name) and the
 * selected team, checked against the event directly: a team further down
 * the list (a shared or bookmarked link) stays selected and is added to the
 * options, while a team of another event is dropped.
 */
export async function loadBadgePrintTeamOptions(eventId: string, selectedTeamId: string | null, limit = BADGE_PRINT_TEAM_OPTIONS) {
  const [teams, selected] = await Promise.all([
    prisma.team.findMany({ where: { eventId }, orderBy: [{ name: "asc" }, { id: "asc" }], take: limit, select: { id: true, name: true } }),
    selectedTeamId ? prisma.team.findFirst({ where: { id: selectedTeamId, eventId }, select: { id: true, name: true } }) : null,
  ]);
  if (selected && !teams.some((team) => team.id === selected.id)) teams.push(selected);
  return { teams, selectedTeamId: selected?.id ?? null };
}

/* ---------- Starting a print run ---------- */

export type BadgePrintRunStarted = {
  runId: string;
  badgeCount: number;
  /** How many matched; more than `badgeCount` when the run was capped at 5,000. */
  matched: number;
  createdAt: string;
};

export type CreateBadgePrintRunResult = { ok: true; data: BadgePrintRunStarted } | Fail;

/** Every chosen registration was deleted between choosing and recording the run. */
class RegistrationsChanged extends Error {}

/**
 * A registration deleted while the run was being recorded (P2003), a
 * duplicate place (P2002) or a transaction that timed out on a busy database
 * (P2028): the person can simply try again.
 */
function isRunStartConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2003", "P2028"].includes(error.code);
}

async function referencesBelongToEvent(eventId: string, filter: BadgePrintFilter) {
  if (filter.teamId && !(await prisma.team.findFirst({ where: { id: filter.teamId, eventId }, select: { id: true } }))) return "Choose a team of this event.";
  if (filter.list && !(await prisma.checkInList.findFirst({ where: { id: filter.list.id, eventId }, select: { id: true } }))) return "Choose a check-in list of this event.";
  return null;
}

/**
 * Start a print run: the people matching the filters (or an earlier run's
 * people, for a reprint), in print order, at most 5,000. Records the run and
 * its badges, and audits it without names, emails or QR values.
 */
export async function createBadgePrintRunForUser(actorUserId: string | null, input: unknown): Promise<CreateBadgePrintRunResult> {
  if (!actorUserId) return fail("You must be signed in.");
  const parsed = createBadgePrintRunSchema.safeParse(input);
  if (!parsed.success) return fail("Check the print settings and try again.");
  if (await isActionRateLimited("badgePrintRun", actorUserId)) return fail("Too many print runs. Try again shortly.");
  const access = await resolveDeskAccess(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!access.ok) return access;
  const { event, organisation } = access;
  const { layout, source } = parsed.data;

  let rsvpIds: string[];
  let sort: BadgePrintSort = parsed.data.sort;
  let reprintOf: string | null = null;
  if (source.kind === "filter") {
    const refused = await referencesBelongToEvent(event.id, source.filter);
    if (refused) return fail(refused);
    rsvpIds = (await findBadgeCandidates(event.id, source.filter, sort)).map((row) => row.rsvpId);
  } else {
    const earlier = await prisma.badgePrint.findFirst({ where: { id: source.runId, eventId: event.id }, select: { id: true, sort: true } });
    if (!earlier) return fail(BADGE_PRINT_RUN_NOT_FOUND_MESSAGE);
    reprintOf = earlier.id;
    sort = earlier.sort as BadgePrintSort;
    // The same people in the same order; a registration rejected since is left out.
    const items = await prisma.badgePrintItem.findMany({
      where: { badgePrintId: earlier.id, rsvp: { eventId: event.id, status: { not: RsvpStatus.REJECTED } } },
      orderBy: { position: "asc" },
      select: { rsvpId: true },
    });
    rsvpIds = items.map((item) => item.rsvpId);
  }
  if (rsvpIds.length === 0) return fail(source.kind === "filter" ? BADGE_PRINT_NO_MATCH_MESSAGE : "No one from that print run is still registered.");

  const matched = rsvpIds.length;
  const candidates = rsvpIds.slice(0, MAX_BADGES_PER_RUN);
  let run: { id: string; createdAt: Date; badgeCount: number; matched: number };
  try {
    run = await prisma.$transaction(async (tx) => {
      // The people were chosen outside the transaction: drop anyone whose
      // registration was deleted since, keeping the print order.
      const stillThere = new Set(
        (await tx.rSVP.findMany({ where: { id: { in: candidates }, eventId: event.id }, select: { id: true } })).map((row) => row.id),
      );
      const chosen = candidates.filter((rsvpId) => stillThere.has(rsvpId));
      if (chosen.length === 0) throw new RegistrationsChanged();
      const matchedNow = matched - (candidates.length - chosen.length);
      const created = await tx.badgePrint.create({
        data: { eventId: event.id, printedByUserId: actorUserId, badgeCount: chosen.length, layout, sort },
        select: { id: true, createdAt: true },
      });
      await tx.badgePrintItem.createMany({ data: chosen.map((rsvpId, position) => ({ badgePrintId: created.id, rsvpId, position })) });
      const filter = source.kind === "filter" ? source.filter : null;
      await recordAuditEvent({
        action: "BADGES_PRINTED",
        actorUserId,
        organisationId: organisation.id,
        targetType: "BadgePrint",
        targetId: created.id,
        // Counts and filter names only: never a name, email, team, list or QR value.
        metadata: {
          eventId: event.id,
          badgeCount: chosen.length,
          matched: matchedNow,
          layout,
          sort,
          reprintOf,
          status: filter?.status ?? null,
          crew: filter?.crew ?? null,
          checkedIn: filter?.checkedIn ?? null,
          team: filter ? filter.teamId !== null : null,
          list: filter?.list?.state ?? null,
          printed: filter?.printed ?? null,
        },
        client: tx,
      });
      return { ...created, badgeCount: chosen.length, matched: matchedNow };
    });
  } catch (error) {
    if (error instanceof RegistrationsChanged || isRunStartConflict(error)) return fail(BADGE_PRINT_REGISTRATIONS_CHANGED_MESSAGE);
    throw error;
  }
  return { ok: true, data: { runId: run.id, badgeCount: run.badgeCount, matched: run.matched, createdAt: run.createdAt.toISOString() } };
}

/* ---------- Fetching a batch to print ---------- */

/** One badge as the print window draws it: the desk's badge fields, QR value included. */
export type BadgePrintAttendee = {
  rsvpId: string;
  displayName: string;
  email: string | null;
  /** The registration's check-in code, or the pass QR (`badgeQrValue`); never the ticket token. Drawn into the badge only; never stored. */
  checkInQrToken: string;
  checkInDetails: CheckInDetail[];
  registrationDetails: RegistrationDetail[];
  teamName: string | null;
};

export type BadgePrintBatchResult = { ok: true; data: { runId: string; batch: number; badgeCount: number; attendees: BadgePrintAttendee[] } } | Fail;

/**
 * One batch (up to 200 badges, in the run's order) of a run this person
 * started in the last 24 hours, while they still have check-in access.
 * Registrations rejected since the run started are left out.
 */
export async function loadBadgePrintBatchForUser(actorUserId: string | null, input: unknown, now = new Date()): Promise<BadgePrintBatchResult> {
  if (!actorUserId) return fail("You must be signed in.");
  const parsed = loadBadgePrintBatchSchema.safeParse(input);
  if (!parsed.success) return fail("Check the print run and try again.");
  if (await isActionRateLimited("badgePrintBatch", actorUserId)) return fail("Too many print requests. Try again shortly.");
  const access = await resolveDeskAccess(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!access.ok) return access;
  const { event } = access;

  const run = await prisma.badgePrint.findFirst({
    where: { id: parsed.data.runId, eventId: event.id },
    select: { id: true, printedByUserId: true, createdAt: true, badgeCount: true },
  });
  // Someone else's run is as good as missing: its QR values are theirs to print.
  if (!run || run.printedByUserId !== actorUserId) return fail(BADGE_PRINT_RUN_NOT_FOUND_MESSAGE);
  if (!badgePrintRunIsOpen(run.createdAt, now)) return fail(BADGE_PRINT_RUN_CLOSED_MESSAGE);
  const from = parsed.data.batch * BADGE_PRINT_BATCH_SIZE;
  if (from >= run.badgeCount) return fail(BADGE_PRINT_RUN_NOT_FOUND_MESSAGE);

  const items = await prisma.badgePrintItem.findMany({
    where: { badgePrintId: run.id, position: { gte: from, lt: from + BADGE_PRINT_BATCH_SIZE } },
    orderBy: { position: "asc" },
    select: {
      rsvp: {
        select: {
          id: true,
          eventId: true,
          status: true,
          guestName: true,
          guestEmail: true,
          scanCode: true,
          user: { select: { name: true, email: true } },
          team: { select: { name: true } },
          crewMember: { select: { foodPreference: true } },
          pass: { select: { scanCode: true } },
          answers: { select: { valueText: true, valueBool: true, valueNumber: true, valueDate: true, field: { select: { key: true, label: true } } }, orderBy: { id: "asc" } },
        },
      },
    },
  });

  const attendees = items
    .map((item) => item.rsvp)
    .filter((rsvp) => rsvp.eventId === event.id && rsvp.status !== RsvpStatus.REJECTED)
    .map((rsvp): BadgePrintAttendee => ({
      rsvpId: rsvp.id,
      displayName: attendeeLabel(rsvp),
      email: rsvp.user?.email ?? rsvp.guestEmail,
      checkInQrToken: badgeQrValue(rsvp),
      checkInDetails: getCheckInDetails(rsvp.answers, rsvp.crewMember),
      registrationDetails: getRegistrationDetails(rsvp.answers),
      teamName: rsvp.team?.name ?? null,
    }));
  return { ok: true, data: { runId: run.id, batch: parsed.data.batch, badgeCount: run.badgeCount, attendees } };
}
