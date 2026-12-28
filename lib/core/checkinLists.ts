import "server-only";

import { revalidatePath } from "next/cache";
import { EventPermission, Prisma, type RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { canAccessEvent, canViewEventDashboard } from "@/lib/eventAccess";
import { isActionRateLimited, isUserRateLimited } from "@/lib/actionRateLimit";
import type { Bucket } from "@/lib/rateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { parseCheckInPayload } from "@/lib/checkIn";
import { NOT_REGISTERED_MESSAGE, resolvePassScanCode, scannedTicketWhere } from "@/lib/core/passScan";
import { escapeLikePattern } from "@/lib/core/teams";
import {
  MAX_CHECK_IN_LISTS,
  alreadyInListMessage,
  createCheckInListSchema,
  listCheckInSchema,
  listLookupSchema,
  reorderCheckInListsSchema,
  undoListCheckInSchema,
  updateCheckInListSchema,
  perDayListName,
  type CheckInListSource,
} from "@/lib/checkInLists";
import { checkInDayFromDbDate, checkInDayToDbDate, eventCheckInDays } from "@/lib/checkInDays";
import { listEntryTimes } from "@/lib/checkInDayState";
import { commitListCheckIn, commitUndoListCheckIn } from "@/lib/checkInListMutations";
import type { ActionResult } from "@/app/actions/org";
import { flattenZodErrors } from "@/app/actions/utils";
import { z } from "@/lib/zod";
import { LIST_ROSTER_FILTERS, loadCheckInListRosterPage, type ListRosterPage } from "@/lib/eventDashboard/checkInLists";

/*
 * Custom check-in lists: the mutation core shared by the Server Actions in
 * app/actions/checkin-lists.ts and, later, the mobile API. Everything is
 * scoped to one standalone event of the organisation named by the caller.
 *
 * - Managing lists (create, rename, reorder, archive, restore, the
 *   requires-entry switch) needs organisation OWNER/ADMIN or the event's
 *   `EDIT_DETAILS` grant.
 * - Checking people into or out of a list needs OWNER/ADMIN or `CHECK_IN`,
 *   exactly like entry check-in, and uses the same `checkin` rate limit.
 *
 * An event outside the organisation, or one the caller cannot open at all,
 * answers "Event not found." (mapped to NOT_FOUND by the mobile layer).
 */

export type CheckInListOptions = { source?: CheckInListSource };

export type CheckInListSummary = {
  id: string;
  name: string;
  sortOrder: number;
  archived: boolean;
  requiresEntryCheckIn: boolean;
  /** Per-day events: the day this list belongs to (`YYYY-MM-DD`), or null for any day. */
  eventDay: string | null;
  /** Session check-in (docs/SESSION_CHECK_IN.md): the programme session this list tracks, or null for an organiser's own list. */
  sessionId: string | null;
  /** An organiser's own list the PIN door station may use; always false on session lists. */
  stationEnabled: boolean;
};

export type ListCheckInResultData = {
  listId: string;
  listName: string;
  rsvpId: string;
  displayName: string;
  email: string | null;
  status: RsvpStatus;
  alreadyCheckedIn: boolean;
  /** When this guest was checked into the list. */
  checkedInAt: string;
  /** Entry check-in time, unchanged by list check-ins; for per-day events, entry on the list's day (or today). */
  entryCheckedInAt: string | null;
  /** "Checked in to Swag" or "Already checked in to Swag at 10:42". */
  message: string;
};

export type ListLookupRow = {
  rsvpId: string;
  displayName: string;
  email: string | null;
  status: RsvpStatus;
  entryCheckedInAt: string | null;
  listCheckedInAt: string | null;
};

type Need = "manage" | "checkIn";

const fail = (error: string, extra: { needsForce?: boolean; fieldErrors?: Record<string, string[]>; code?: "NOT_REGISTERED" } = {}) => ({ ok: false as const, error, ...extra });

function attendeeLabel(r: { user: { name: string | null; email: string | null } | null; guestName: string | null; guestEmail: string | null }) {
  return r.user?.name?.trim() || r.guestName?.trim() || r.user?.email || r.guestEmail || "Guest";
}

/**
 * The caller, the organisation and one of its events, with the permission and
 * rate limit `need` and `bucket` ask for. Shared with lib/core/sessionCheckIn.ts.
 */
export async function resolveCheckInListEvent(actorUserId: string | null, organisationSlug: string, eventId: string, need: Need, bucket: Bucket) {
  return resolveEvent(actorUserId, organisationSlug, eventId, need, bucket);
}

async function resolveEvent(actorUserId: string | null, organisationSlug: string, eventId: string, need: Need, bucket: Bucket) {
  if (!actorUserId) return fail("You must be signed in.");
  // Checking people in is per operator (gate devices share the venue IP);
  // managing lists keeps the per-user and per-IP dashboard budget.
  if (bucket === "checkin" ? await isUserRateLimited("checkinUser", actorUserId) : await isActionRateLimited(bucket, actorUserId)) {
    return fail(need === "checkIn" ? "Too many check-in requests. Please try again shortly." : "Too many changes. Please try again shortly.");
  }
  const org = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true, slug: true } });
  if (!org) return fail("Event not found.");
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId: org.id }, select: { id: true, organisationId: true, timezone: true, eventGroupId: true, dailyCheckIn: true, startDateTime: true, endDateTime: true, checkInDayStartMinute: true } });
  if (!event) return fail("Event not found.");
  const permission = need === "manage" ? EventPermission.EDIT_DETAILS : EventPermission.CHECK_IN;
  if (!(await canAccessEvent({ userId: actorUserId, organisationId: org.id, eventId: event.id, permission }))) {
    if (!(await canViewEventDashboard({ userId: actorUserId, organisationId: org.id, eventId: event.id }))) return fail("Event not found.");
    return fail(need === "manage" ? "You do not have permission to manage check-in lists." : "You do not have permission to operate check-in.");
  }
  return { ok: true as const, org, event, actorUserId };
}

export function revalidateLists(orgSlug: string, eventId: string) {
  revalidatePath(`/dashboard/${orgSlug}/event/${eventId}`);
  revalidatePath(`/dashboard/${orgSlug}/event/${eventId}/check-in`);
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export const toCheckInListSummary = (list: Omit<CheckInListSummary, "eventDay"> & { eventDay: Date | null }): CheckInListSummary => ({
  id: list.id,
  name: list.name,
  sortOrder: list.sortOrder,
  archived: list.archived,
  requiresEntryCheckIn: list.requiresEntryCheckIn,
  eventDay: list.eventDay ? checkInDayFromDbDate(list.eventDay) : null,
  sessionId: list.sessionId,
  stationEnabled: list.stationEnabled,
});
const toSummary = toCheckInListSummary;

export const checkInListSummarySelect = { id: true, name: true, sortOrder: true, archived: true, requiresEntryCheckIn: true, eventDay: true, sessionId: true, stationEnabled: true } as const;
const summarySelect = checkInListSummarySelect;

/** Session lists follow the programme (lib/core/sessionCheckIn.ts); organisers never rename, archive or restore them by hand. */
export const SESSION_LIST_MANAGED = "Session lists follow the programme: rename or unpublish the session instead.";

export async function createCheckInListForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<CheckInListSummary>> {
  const parsed = createCheckInListSchema.safeParse(input);
  if (!parsed.success) return fail("Check the list name.", { fieldErrors: flattenZodErrors(parsed.error) });
  const { organisationSlug, eventId, name, requiresEntryCheckIn, eachDay } = parsed.data;
  const ctx = await resolveEvent(actorUserId, organisationSlug, eventId, "manage", "create");
  if (!ctx.ok) return ctx;
  // "Create one for each day" (docs/DAILY_CHECK_IN.md): one list per event day.
  if (eachDay && !ctx.event.dailyCheckIn) return fail("Turn on separate check-in for each day first.");
  const plan = eachDay
    ? eventCheckInDays(ctx.event).map((day) => ({ name: perDayListName(name, day.number), eventDay: checkInDayToDbDate(day.date) }))
    : [{ name, eventDay: null as Date | null }];

  try {
    const created = await prisma.$transaction(async (tx) => {
      // Serialise list creation per event so the cap and the next position hold.
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.event.id} FOR UPDATE`;
      // Session lists (docs/SESSION_CHECK_IN.md) have their own cap and order.
      const aggregate = await tx.checkInList.aggregate({ where: { eventId: ctx.event.id, sessionId: null }, _count: { _all: true }, _max: { sortOrder: true } });
      if (aggregate._count._all + plan.length > MAX_CHECK_IN_LISTS) return null;
      const createdLists = [];
      for (const [index, item] of plan.entries()) {
        const list = await tx.checkInList.create({
          data: { eventId: ctx.event.id, name: item.name, eventDay: item.eventDay, requiresEntryCheckIn: Boolean(requiresEntryCheckIn), sortOrder: (aggregate._max.sortOrder ?? -1) + 1 + index },
          select: summarySelect,
        });
        await recordAuditEvent({
          action: "CHECK_IN_LIST_CREATED",
          actorUserId: ctx.actorUserId,
          organisationId: ctx.org.id,
          targetType: "CheckInList",
          targetId: list.id,
          metadata: { eventId: ctx.event.id, requiresEntryCheckIn: list.requiresEntryCheckIn, perDay: Boolean(item.eventDay) },
          client: tx,
        });
        createdLists.push(list);
      }
      return createdLists[0] ?? null;
    });
    if (!created) return fail(eachDay ? `An event can have up to ${MAX_CHECK_IN_LISTS} check-in lists, and one per day would go over that.` : `An event can have up to ${MAX_CHECK_IN_LISTS} check-in lists.`);
    revalidateLists(ctx.org.slug, ctx.event.id);
    return { ok: true, data: toSummary(created) };
  } catch (error) {
    if (isUniqueViolation(error)) return fail(`There is already a list called “${name}”.`, { fieldErrors: { name: ["Choose a different name."] } });
    throw error;
  }
}

export async function updateCheckInListForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<CheckInListSummary>> {
  const parsed = updateCheckInListSchema.safeParse(input);
  if (!parsed.success) return fail("Check the list details.", { fieldErrors: flattenZodErrors(parsed.error) });
  const { organisationSlug, eventId, listId, name, requiresEntryCheckIn, archived } = parsed.data;
  const ctx = await resolveEvent(actorUserId, organisationSlug, eventId, "manage", "action");
  if (!ctx.ok) return ctx;

  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "CheckInList" WHERE "id" = ${listId} FOR UPDATE`;
      const current = await tx.checkInList.findFirst({ where: { id: listId, eventId: ctx.event.id }, select: summarySelect });
      if (!current) return { kind: "error", error: "List not found." } as const;
      // A session list takes its session's title and follows its publication;
      // only "Only after entry check-in" is the organiser's to change.
      if (current.sessionId && ((name !== undefined && name !== current.name) || (archived !== undefined && archived !== current.archived))) {
        return { kind: "error", error: SESSION_LIST_MANAGED } as const;
      }
      // An archived list is read-only: the only change it accepts is a restore.
      const staysArchived = current.archived && archived !== false;
      if (staysArchived && (name !== undefined || requiresEntryCheckIn !== undefined)) {
        return { kind: "error", error: "Restore this list before changing it." } as const;
      }
      const renamed = name !== undefined && name !== current.name;
      const archiveChanged = archived !== undefined && archived !== current.archived;
      const entryChanged = requiresEntryCheckIn !== undefined && requiresEntryCheckIn !== current.requiresEntryCheckIn;
      if (!renamed && !archiveChanged && !entryChanged) return { kind: "ok", list: current } as const;
      const list = await tx.checkInList.update({
        where: { id: current.id },
        data: {
          ...(renamed ? { name } : {}),
          ...(archiveChanged ? { archived } : {}),
          ...(entryChanged ? { requiresEntryCheckIn } : {}),
        },
        select: summarySelect,
      });
      const action = archiveChanged ? (list.archived ? "CHECK_IN_LIST_ARCHIVED" : "CHECK_IN_LIST_RESTORED") : renamed ? "CHECK_IN_LIST_RENAMED" : "CHECK_IN_LIST_UPDATED";
      await recordAuditEvent({
        action,
        actorUserId: ctx.actorUserId,
        organisationId: ctx.org.id,
        targetType: "CheckInList",
        targetId: list.id,
        metadata: { eventId: ctx.event.id, renamed, archived: list.archived, requiresEntryCheckIn: list.requiresEntryCheckIn },
        client: tx,
      });
      return { kind: "ok", list } as const;
    });
    if (result.kind === "error") return fail(result.error);
    revalidateLists(ctx.org.slug, ctx.event.id);
    return { ok: true, data: toSummary(result.list) };
  } catch (error) {
    if (isUniqueViolation(error)) {
      return fail(name ? `There is already a list called “${name}”.` : "Another open list already uses this name. Rename one of them first.", { fieldErrors: { name: ["Choose a different name."] } });
    }
    throw error;
  }
}

export async function reorderCheckInListsForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = reorderCheckInListsSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid list order.", { fieldErrors: flattenZodErrors(parsed.error) });
  const { organisationSlug, eventId, listIds } = parsed.data;
  const ctx = await resolveEvent(actorUserId, organisationSlug, eventId, "manage", "action");
  if (!ctx.ok) return ctx;

  const ok = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.event.id} FOR UPDATE`;
    // Only organisers' own lists have a position; session lists sort by time.
    const owned = await tx.checkInList.count({ where: { eventId: ctx.event.id, sessionId: null, id: { in: listIds } } });
    if (owned !== listIds.length) return false;
    for (const [index, id] of listIds.entries()) {
      await tx.checkInList.update({ where: { id }, data: { sortOrder: index } });
    }
    await recordAuditEvent({
      action: "CHECK_IN_LISTS_REORDERED",
      actorUserId: ctx.actorUserId,
      organisationId: ctx.org.id,
      targetType: "Event",
      targetId: ctx.event.id,
      metadata: { lists: listIds.length },
      client: tx,
    });
    return true;
  });
  if (!ok) return fail("List not found.");
  revalidateLists(ctx.org.slug, ctx.event.id);
  return { ok: true };
}

const rsvpInclude = { user: { select: { name: true, email: true } } } as const;

type ListCheckInContext = { event: { id: string; organisationId: string; timezone: string; dailyCheckIn: boolean; startDateTime: Date; endDateTime: Date; checkInDayStartMinute: number; eventGroupId: string | null }; actorUserId: string | null };
type ScanList = { id: string; name: string; eventDay: Date | null };
type ScannedRsvp = Prisma.RSVPGetPayload<{ include: typeof rsvpInclude }>;

/**
 * The registration a scan or search pick names, inside the context's event:
 * a ticket's check-in code, the ticket URL or token of an older QR, or a typed code (the same parser as entry), an
 * event-group pass QR, or an RSVP id from this event's search. Shared by the
 * desk, room mode and the PIN door station (lib/core/sessionCheckIn.ts).
 */
export async function findListRsvp(event: ListCheckInContext["event"], input: { rawInput?: string; rsvpId?: string }): Promise<{ ok: true; rsvp: ScannedRsvp; token: string | null } | ReturnType<typeof fail>> {
  if (input.rawInput) {
    const token = parseCheckInPayload(input.rawInput);
    if (!token) return fail("Could not read a ticket code from that input.");
    // A ticket's check-in code, or the ticket token an older QR carries.
    let rsvp = await prisma.rSVP.findUnique({ where: scannedTicketWhere(token), include: rsvpInclude });
    if (!rsvp) {
      // An event-group pass QR resolves to this event's registration for that pass.
      const scanned = await resolvePassScanCode(event, token);
      if (scanned.kind === "not-registered") return fail(NOT_REGISTERED_MESSAGE, { code: "NOT_REGISTERED" });
      if (scanned.kind === "registered") rsvp = await prisma.rSVP.findUnique({ where: { id: scanned.rsvpId }, include: rsvpInclude });
    }
    if (!rsvp) return fail("No matching ticket found.");
    if (rsvp.eventId !== event.id) return fail("This ticket is not for this event.");
    return { ok: true, rsvp, token };
  }
  const rsvp = await prisma.rSVP.findFirst({ where: { id: input.rsvpId, eventId: event.id }, include: rsvpInclude });
  if (!rsvp) return fail("RSVP not found.");
  return { ok: true, rsvp, token: null };
}

export type ListCheckInOutcome =
  | { ok: true; rsvp: ScannedRsvp; already: boolean; checkedInAt: Date; entryCheckedInAt: Date | null; message: string; token: string | null }
  | ReturnType<typeof fail>;

/**
 * Checks the named registration into `list` (already loaded inside the
 * context's event and not archived): the shared core of the desk, room mode
 * and the PIN door station. `force` is the waitlist Override, which the
 * caller has already limited to who may use it.
 */
export async function checkRsvpIntoList(ctx: ListCheckInContext, list: ScanList, input: { rawInput?: string; rsvpId?: string; force: boolean }, source: CheckInListSource): Promise<ListCheckInOutcome> {
  const found = await findListRsvp(ctx.event, input);
  if (!found.ok) return found;
  const { rsvp } = found;
  const committed = await commitListCheckIn({
    listId: list.id,
    rsvpId: rsvp.id,
    actorUserId: ctx.actorUserId,
    source,
    checkedInAt: new Date(),
    force: input.force,
  });
  if (committed.state === "missing") return fail("RSVP not found.");
  if (committed.state === "ineligible") {
    return committed.gate.needsForce ? fail(committed.gate.reason, { needsForce: true }) : fail(committed.gate.reason);
  }
  const already = committed.state === "already-checked-in";
  const entryAt = (await listEntryTimes(ctx.event, list, [rsvp])).get(rsvp.id) ?? null;
  return {
    ok: true,
    rsvp,
    already,
    checkedInAt: committed.checkedInAt,
    entryCheckedInAt: entryAt,
    message: already ? alreadyInListMessage(list.name, committed.checkedInAt, ctx.event.timezone) : `Checked in to ${list.name}`,
    token: found.token,
  };
}

/** The signed-in desk's answer for one list check-in (also room mode's, with the session added). */
export function toListCheckInResult(list: { id: string; name: string }, outcome: Extract<ListCheckInOutcome, { ok: true }>): ListCheckInResultData {
  return {
    listId: list.id,
    listName: list.name,
    rsvpId: outcome.rsvp.id,
    displayName: attendeeLabel(outcome.rsvp),
    email: outcome.rsvp.user?.email ?? outcome.rsvp.guestEmail,
    status: outcome.rsvp.status,
    alreadyCheckedIn: outcome.already,
    checkedInAt: outcome.checkedInAt.toISOString(),
    entryCheckedInAt: outcome.entryCheckedInAt?.toISOString() ?? null,
    message: outcome.message,
  };
}

export async function checkInToListForUser(actorUserId: string | null, input: unknown, options: CheckInListOptions = {}): Promise<ActionResult<ListCheckInResultData>> {
  const parsed = listCheckInSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid input.", { fieldErrors: flattenZodErrors(parsed.error) });
  const { organisationSlug, eventId, listId, rawInput, rsvpId, force } = parsed.data;
  const ctx = await resolveEvent(actorUserId, organisationSlug, eventId, "checkIn", "checkin");
  if (!ctx.ok) return ctx;

  const list = await prisma.checkInList.findFirst({ where: { id: listId, eventId: ctx.event.id }, select: { id: true, name: true, archived: true, eventDay: true } });
  if (!list) return fail("List not found.");
  if (list.archived) return fail("This list is archived and read-only.");

  const outcome = await checkRsvpIntoList(ctx, list, { rawInput, rsvpId, force: Boolean(force) }, options.source ?? "online");
  if (!outcome.ok) return outcome;
  if (!outcome.already) revalidateLists(ctx.org.slug, ctx.event.id);
  return { ok: true, data: toListCheckInResult(list, outcome) };
}

export async function undoListCheckInForUser(actorUserId: string | null, input: unknown, options: CheckInListOptions = {}): Promise<ActionResult> {
  const parsed = undoListCheckInSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid input.", { fieldErrors: flattenZodErrors(parsed.error) });
  const { organisationSlug, eventId, listId, rsvpId } = parsed.data;
  const ctx = await resolveEvent(actorUserId, organisationSlug, eventId, "checkIn", "checkin");
  if (!ctx.ok) return ctx;

  const [list, rsvp] = await Promise.all([
    prisma.checkInList.findFirst({ where: { id: listId, eventId: ctx.event.id }, select: { id: true } }),
    prisma.rSVP.findFirst({ where: { id: rsvpId, eventId: ctx.event.id }, select: { id: true } }),
  ]);
  if (!list) return fail("List not found.");
  if (!rsvp) return fail("RSVP not found.");

  const result = await commitUndoListCheckIn({ listId: list.id, rsvpId: rsvp.id, actorUserId: ctx.actorUserId, source: options.source ?? "online" });
  if (result === "missing") return fail("List not found.");
  if (result === "archived") return fail("This list is archived and read-only.");
  if (result === "not-checked-in") return fail("This guest is not checked in to this list.");
  revalidateLists(ctx.org.slug, ctx.event.id);
  return { ok: true };
}

/** Search for the list desk: the entry lookup plus each guest's state in this list. */
export async function lookupListAttendeesForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ rows: ListLookupRow[] }>> {
  const parsed = listLookupSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid input.", { fieldErrors: flattenZodErrors(parsed.error) });
  const { organisationSlug, eventId, listId, query } = parsed.data;
  const ctx = await resolveEvent(actorUserId, organisationSlug, eventId, "checkIn", "checkin");
  if (!ctx.ok) return ctx;

  const list = await prisma.checkInList.findFirst({ where: { id: listId, eventId: ctx.event.id }, select: { id: true, eventDay: true } });
  if (!list) return fail("List not found.");

  // `%` and `_` match literally (Prisma `contains` passes them through as wildcards).
  const q = escapeLikePattern(query.trim());
  const rsvps = await prisma.rSVP.findMany({
    where: {
      eventId: ctx.event.id,
      OR: [
        { guestEmail: { contains: q, mode: "insensitive" } },
        { guestName: { contains: q, mode: "insensitive" } },
        { user: { email: { contains: q, mode: "insensitive" } } },
        { user: { name: { contains: q, mode: "insensitive" } } },
      ],
    },
    take: 12,
    orderBy: { createdAt: "desc" },
    include: { ...rsvpInclude, checkInListRecords: { where: { listId: list.id }, select: { checkedInAt: true } } },
  });
  const entry = await listEntryTimes(ctx.event, list, rsvps);
  return {
    ok: true,
    data: {
      rows: rsvps.map((r) => ({
        rsvpId: r.id,
        displayName: attendeeLabel(r),
        email: r.user?.email ?? r.guestEmail,
        status: r.status,
        entryCheckedInAt: entry.get(r.id)?.toISOString() ?? null,
        listCheckedInAt: r.checkInListRecords[0]?.checkedInAt.toISOString() ?? null,
      })),
    },
  };
}

const listRosterPageSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(128),
    listId: z.string().trim().min(1).max(128),
    filter: z.enum(LIST_ROSTER_FILTERS).optional(),
    query: z.string().max(100).optional(),
    cursor: z.string().max(160).nullable().optional(),
  })
  .strict();

/**
 * One page of "Guests for <list>" on the list desk (filter chips, search,
 * "Show more"). Read-only, with the same CHECK_IN access as checking guests
 * into the list, on the search rate-limit bucket; the list is re-read inside
 * the event.
 */
export async function listRosterPageForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<ListRosterPage>> {
  const parsed = listRosterPageSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid input.");
  const { organisationSlug, eventId, listId, filter, query, cursor } = parsed.data;
  const ctx = await resolveEvent(actorUserId, organisationSlug, eventId, "checkIn", "search");
  if (!ctx.ok) return ctx;
  const list = await prisma.checkInList.findFirst({ where: { id: listId, eventId: ctx.event.id }, select: { id: true, requiresEntryCheckIn: true, eventDay: true } });
  if (!list) return fail("List not found.");
  return { ok: true, data: await loadCheckInListRosterPage(ctx.event.id, list, { filter, query: query?.trim() ?? "", cursor: cursor ?? null }) };
}
