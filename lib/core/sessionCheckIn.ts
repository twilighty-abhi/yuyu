import "server-only";

import { ContentVisibility, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import type { ActionResult } from "@/app/actions/org";
import {
  checkRsvpIntoList,
  checkInListSummarySelect,
  resolveCheckInListEvent,
  revalidateLists,
  toCheckInListSummary,
  toListCheckInResult,
  type CheckInListOptions,
  type CheckInListSummary,
  type ListCheckInResultData,
} from "@/lib/core/checkinLists";
import { loadCheckInLists, type CheckInListView } from "@/lib/eventDashboard/checkInLists";
import {
  MAX_SESSION_CHECK_IN_LISTS,
  checkInListStationSchema,
  nextRoomSession,
  pickRoomSession,
  roomCheckInSchema,
  roomIdleMessage,
  roomSessionWindows,
  sessionCheckInSettingSchema,
  checkInDeskListsSchema,
  sessionListName,
  stationSessionCheckInSettingSchema,
  type RoomSessionWindow,
  type SessionListOption,
} from "@/lib/sessionCheckIn";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { stationDisplayName } from "@/lib/stationPrivacy";

/*
 * Session check-in (docs/SESSION_CHECK_IN.md; roadmap 4.2), built on custom
 * check-in lists rather than a new mechanism:
 *
 * - "Track attendance at sessions" (`Event.sessionCheckIn`, `EDIT_DETAILS`,
 *   like managing lists) keeps one list per published session, created with
 *   "Only after entry check-in" on. `syncSessionCheckInLists` is the only
 *   writer of session lists: it creates missing ones, renames them after
 *   their session, and archives (keeping every check-in) or restores them as
 *   the switch and the session's publication change. Deleting a session
 *   deletes its list (cascade), as the roadmap asks.
 * - Room mode checks a scan into whichever session runs in a room (track)
 *   now, from `ROOM_LEAD_MINUTES` before its live start to its live end,
 *   delays included (lib/sessionCheckIn.ts).
 * - The PIN door station reaches only the lists an organisation admin
 *   allows: organisers' own lists with `stationEnabled`, and session lists
 *   (in room mode only) when `Event.stationSessionCheckIn` is on.
 */

type Tx = Prisma.TransactionClient;

const fail = (error: string, extra: { needsForce?: boolean; code?: "NOT_REGISTERED" | "NO_SESSION" } = {}) => ({ ok: false as const, error, ...extra });

export type SessionSyncResult = { created: number; restored: number; archived: number; renamed: number; capped: boolean };

/**
 * Brings one event's session lists in line with its switch and programme,
 * inside the caller's transaction. Locks the `Event` row first, the same
 * lock list creation takes, so two syncs (or a sync and a new custom list)
 * never race. Session lists sort by their session's time, so they keep
 * `sortOrder` 0. At most `MAX_SESSION_CHECK_IN_LISTS` lists are created per
 * event, earliest sessions first; `capped` says when some were left out.
 */
export async function syncSessionCheckInLists(tx: Tx, eventId: string): Promise<SessionSyncResult> {
  await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
  const result: SessionSyncResult = { created: 0, restored: 0, archived: 0, renamed: 0, capped: false };
  const event = await tx.event.findUnique({ where: { id: eventId }, select: { sessionCheckIn: true } });
  if (!event) return result;
  const [sessions, lists] = await Promise.all([
    tx.eventSession.findMany({ where: { eventId }, select: { id: true, title: true, visibility: true }, orderBy: [{ startDateTime: "asc" }, { sortOrder: "asc" }, { id: "asc" }] }),
    tx.checkInList.findMany({ where: { eventId, sessionId: { not: null } }, select: { id: true, sessionId: true, name: true, archived: true } }),
  ]);
  const bySession = new Map(lists.map((list) => [list.sessionId!, list]));
  let total = lists.length;
  for (const session of sessions) {
    const wanted = event.sessionCheckIn && session.visibility === ContentVisibility.PUBLISHED;
    const name = sessionListName(session.title);
    const list = bySession.get(session.id);
    if (!list) {
      if (!wanted) continue;
      if (total >= MAX_SESSION_CHECK_IN_LISTS) {
        result.capped = true;
        continue;
      }
      await tx.checkInList.create({ data: { eventId, sessionId: session.id, name, requiresEntryCheckIn: true, sortOrder: 0 } });
      total += 1;
      result.created += 1;
      continue;
    }
    const archived = !wanted;
    if (list.name === name && list.archived === archived) continue;
    if (list.archived !== archived) {
      if (archived) result.archived += 1;
      else result.restored += 1;
    }
    if (list.name !== name) result.renamed += 1;
    await tx.checkInList.update({ where: { id: list.id }, data: { name, archived } });
  }
  return result;
}

/**
 * Runs the sync after a programme change (a session saved: created,
 * renamed, published or hidden). Never throws: a failed sync is logged
 * without detail and the next change or switch catches it up.
 */
export async function syncSessionCheckInListsAfterProgrammeChange(eventId: string): Promise<void> {
  try {
    const enabled = await prisma.event.findUnique({ where: { id: eventId }, select: { sessionCheckIn: true } });
    // An event that never turned tracking on has no session lists to keep in step.
    if (!enabled?.sessionCheckIn && !(await prisma.checkInList.findFirst({ where: { eventId, sessionId: { not: null } }, select: { id: true } }))) return;
    await prisma.$transaction((tx) => syncSessionCheckInLists(tx, eventId));
  } catch {
    console.warn("[session check-in] could not update the session lists after a programme change");
  }
}

export type SessionCheckInSetting = { sessionCheckIn: boolean; sync: SessionSyncResult };

/**
 * "Track attendance at sessions" on the Check-in tab. Needs the same access
 * as managing check-in lists (organisation `events.manage` or the event's
 * `EDIT_DETAILS`). Turning it off archives the session lists and keeps every
 * check-in; turning it on again restores them.
 */
export async function setSessionCheckInForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<SessionCheckInSetting>> {
  const parsed = sessionCheckInSettingSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid setting.");
  const { organisationSlug, eventId, enabled } = parsed.data;
  const ctx = await resolveCheckInListEvent(actorUserId, organisationSlug, eventId, "manage", "action");
  if (!ctx.ok) return ctx;
  const sync = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${ctx.event.id} FOR UPDATE`;
    await tx.event.update({ where: { id: ctx.event.id }, data: { sessionCheckIn: enabled } });
    const synced = await syncSessionCheckInLists(tx, ctx.event.id);
    await recordAuditEvent({
      action: enabled ? "SESSION_CHECK_IN_ENABLED" : "SESSION_CHECK_IN_DISABLED",
      actorUserId: ctx.actorUserId,
      organisationId: ctx.org.id,
      targetType: "Event",
      targetId: ctx.event.id,
      metadata: { created: synced.created, restored: synced.restored, archived: synced.archived, capped: synced.capped },
      client: tx,
    });
    return synced;
  });
  revalidateLists(ctx.org.slug, ctx.event.id);
  return { ok: true, data: { sessionCheckIn: enabled, sync } };
}

/** `events.manage` in the organisation that owns the event; door-station switches need it, like the station PIN. */
async function resolveStationAdmin(actorUserId: string | null, organisationSlug: string, eventId: string) {
  if (!actorUserId) return fail("You must be signed in.");
  if (await isActionRateLimited("action", actorUserId)) return fail("Too many changes. Please try again shortly.");
  const org = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true, slug: true } });
  const event = org ? await prisma.event.findFirst({ where: { id: eventId, organisationId: org.id }, select: { id: true } }) : null;
  if (!org || !event) return fail("Event not found.");
  if (!hasOrgPermission(await getMembership(actorUserId, org.id), "events.manage")) {
    return fail("Only people who manage every event can change what the door station may do.");
  }
  return { ok: true as const, org, event, actorUserId };
}

/** "Door station can check in to sessions": room mode at the PIN door station. */
export async function setStationSessionCheckInForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ stationSessionCheckIn: boolean }>> {
  const parsed = stationSessionCheckInSettingSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid setting.");
  const ctx = await resolveStationAdmin(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  await prisma.$transaction(async (tx) => {
    await tx.event.update({ where: { id: ctx.event.id }, data: { stationSessionCheckIn: parsed.data.enabled } });
    await recordAuditEvent({
      action: "EVENT_STATION_SESSIONS_UPDATED",
      actorUserId: ctx.actorUserId,
      organisationId: ctx.org.id,
      targetType: "Event",
      targetId: ctx.event.id,
      metadata: { stationSessionCheckIn: parsed.data.enabled },
      client: tx,
    });
  });
  revalidateLists(ctx.org.slug, ctx.event.id);
  return { ok: true, data: { stationSessionCheckIn: parsed.data.enabled } };
}

/** "Allow at the door station" on one of the organiser's own lists. Session lists follow the event switch instead. */
export async function setCheckInListStationForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<CheckInListSummary>> {
  const parsed = checkInListStationSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid setting.");
  const ctx = await resolveStationAdmin(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!ctx.ok) return ctx;
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "CheckInList" WHERE "id" = ${parsed.data.listId} FOR UPDATE`;
    const current = await tx.checkInList.findFirst({ where: { id: parsed.data.listId, eventId: ctx.event.id }, select: checkInListSummarySelect });
    if (!current) return { kind: "error", error: "List not found." } as const;
    if (current.sessionId) return { kind: "error", error: "Session lists reach the door station through “Door station can check in to sessions”." } as const;
    if (current.archived) return { kind: "error", error: "Restore this list before changing it." } as const;
    if (current.stationEnabled === parsed.data.stationEnabled) return { kind: "ok", list: current } as const;
    const list = await tx.checkInList.update({ where: { id: current.id }, data: { stationEnabled: parsed.data.stationEnabled }, select: checkInListSummarySelect });
    await recordAuditEvent({
      action: "CHECK_IN_LIST_STATION_UPDATED",
      actorUserId: ctx.actorUserId,
      organisationId: ctx.org.id,
      targetType: "CheckInList",
      targetId: list.id,
      metadata: { eventId: ctx.event.id, stationEnabled: list.stationEnabled },
      client: tx,
    });
    return { kind: "ok", list } as const;
  });
  if (result.kind === "error") return fail(result.error);
  revalidateLists(ctx.org.slug, ctx.event.id);
  return { ok: true, data: toCheckInListSummary(result.list) };
}

/* ---------- Read models ---------- */

export type RoomWindow = RoomSessionWindow & { listId: string };

/**
 * Room-mode windows for one track (or every track): published sessions with
 * an open session list, at their live times. Delays are carried through all
 * of a track's published sessions (as on the programme page), not only the
 * ones with lists.
 */
export async function loadRoomWindows(eventId: string, trackId: string | null): Promise<RoomWindow[]> {
  const sessions = await prisma.eventSession.findMany({
    where: { eventId, visibility: ContentVisibility.PUBLISHED, ...(trackId ? { trackId } : {}) },
    select: { id: true, trackId: true, title: true, startDateTime: true, endDateTime: true, sortOrder: true, delayMinutes: true, checkInList: { select: { id: true, archived: true } } },
  });
  const listBySession = new Map(sessions.filter((session) => session.checkInList && !session.checkInList.archived).map((session) => [session.id, session.checkInList!.id]));
  return roomSessionWindows(sessions)
    .filter((window) => listBySession.has(window.sessionId))
    .map((window) => ({ ...window, title: sessionListName(window.title), listId: listBySession.get(window.sessionId)! }));
}

/** A room-mode screen's data: the room's windows and the server clock they were read at (milliseconds). */
export async function loadRoomScreen(eventId: string, trackId: string): Promise<{ windows: RoomWindow[]; asOf: number }> {
  const windows = await loadRoomWindows(eventId, trackId);
  return { windows, asOf: Date.now() };
}

export type SessionRoom = { id: string; name: string };

/** Rooms (tracks, in programme order) that have at least one open session list. */
export async function loadSessionRooms(eventId: string): Promise<SessionRoom[]> {
  return prisma.eventScheduleTrack.findMany({
    where: { eventId, sessions: { some: { visibility: ContentVisibility.PUBLISHED, checkInList: { is: { archived: false } } } } },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: { id: true, name: true },
  });
}

/** Open session lists for the desk's picker, with their room and live start. */
export async function loadSessionListOptions(eventId: string): Promise<SessionListOption[]> {
  const sessions = await prisma.eventSession.findMany({
    where: { eventId, visibility: ContentVisibility.PUBLISHED },
    select: { id: true, trackId: true, title: true, startDateTime: true, endDateTime: true, sortOrder: true, delayMinutes: true, track: { select: { name: true, sortOrder: true } }, checkInList: { select: { id: true, archived: true } } },
  });
  return effectiveEventProgram(sessions)
    .filter((session) => session.checkInList && !session.checkInList.archived)
    .map((session) => ({
      listId: session.checkInList!.id,
      sessionId: session.id,
      title: session.title,
      trackId: session.trackId,
      trackName: session.track.name,
      trackSortOrder: session.track.sortOrder,
      start: session.effectiveStartDateTime.toISOString(),
    }));
}

/** The session a list tracks, for the desk header: title, room and live times. */
export async function loadListSession(eventId: string, listId: string): Promise<{ title: string; trackName: string; start: string; end: string } | null> {
  const list = await prisma.checkInList.findFirst({ where: { id: listId, eventId }, select: { session: { select: { id: true, trackId: true, title: true, track: { select: { name: true } } } } } });
  if (!list?.session) return null;
  const windows = await prisma.eventSession.findMany({
    where: { eventId, trackId: list.session.trackId, visibility: ContentVisibility.PUBLISHED },
    select: { id: true, trackId: true, title: true, startDateTime: true, endDateTime: true, sortOrder: true, delayMinutes: true },
  });
  const window = roomSessionWindows(windows).find((entry) => entry.sessionId === list.session!.id);
  return window ? { title: list.session.title, trackName: list.session.track.name, start: window.start, end: window.end } : null;
}

/* ---------- The desk's lists and rooms (mobile API) ---------- */

/** A session list's session, at live times (delays included). */
export type DeskListSession = { id: string; trackId: string; trackName: string; start: string; end: string };
export type DeskList = CheckInListView & { session: DeskListSession | null };
export type DeskRoomSession = { listId: string; sessionId: string; title: string; start: string; end: string; opens: string };
export type DeskRoom = { id: string; name: string; current: DeskRoomSession | null; next: DeskRoomSession | null };
export type CheckInDeskLists = { generatedAt: string; lists: DeskList[]; rooms: DeskRoom[] };

const toDeskRoomSession = (window: RoomWindow): DeskRoomSession => ({ listId: window.listId, sessionId: window.sessionId, title: window.title, start: window.start, end: window.end, opens: window.opens });

/**
 * What a signed-in check-in device can open besides entry: the organiser's
 * own open lists (in their order), then open session lists of published
 * sessions (by live start), each with its collected / eligible counts, and
 * the rooms with tracked sessions, each with the session open there now and
 * the next one. The same access as checking guests in to a list (`CHECK_IN`),
 * on the search rate-limit bucket. Archived lists are left out, as on the
 * web desk. Counts, names and times only: no emails or codes.
 */
export async function loadCheckInDeskListsForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<CheckInDeskLists>> {
  const parsed = checkInDeskListsSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid input.");
  const ctx = await resolveCheckInListEvent(actorUserId, parsed.data.organisationSlug, parsed.data.eventId, "checkIn", "search");
  if (!ctx.ok) return ctx;
  const [lists, windows, tracks] = await Promise.all([
    loadCheckInLists(ctx.event.id),
    loadRoomWindows(ctx.event.id, null),
    prisma.eventScheduleTrack.findMany({ where: { eventId: ctx.event.id }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }, { id: "asc" }], select: { id: true, name: true } }),
  ]);
  const now = Date.now();
  const trackNames = new Map(tracks.map((track) => [track.id, track.name]));
  const windowByList = new Map(windows.map((window) => [window.listId, window]));
  const custom: DeskList[] = lists.filter((list) => !list.archived && list.sessionId === null).map((list) => ({ ...list, session: null }));
  // Like the web desk's session picker: open lists of published sessions only.
  const sessions: DeskList[] = lists
    .filter((list) => !list.archived && list.sessionId !== null && windowByList.has(list.id))
    .map((list) => {
      const window = windowByList.get(list.id)!;
      return { ...list, session: { id: window.sessionId, trackId: window.trackId, trackName: trackNames.get(window.trackId) ?? "", start: window.start, end: window.end } };
    })
    .sort((a, b) => Date.parse(a.session!.start) - Date.parse(b.session!.start) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const rooms: DeskRoom[] = tracks
    .map((track) => ({ track, windows: windows.filter((window) => window.trackId === track.id) }))
    .filter(({ windows: trackWindows }) => trackWindows.length > 0)
    .map(({ track, windows: trackWindows }) => {
      const current = pickRoomSession(trackWindows, now);
      const next = nextRoomSession(trackWindows, now);
      return { id: track.id, name: track.name, current: current ? toDeskRoomSession(current) : null, next: next ? toDeskRoomSession(next) : null };
    });
  return { ok: true, data: { generatedAt: new Date(now).toISOString(), lists: [...custom, ...sessions], rooms } };
}

/* ---------- Room mode at the signed-in desk ---------- */

export type RoomCheckInResultData = ListCheckInResultData & { sessionId: string; sessionTitle: string };

/**
 * Room mode: checks a scan (or a search pick) into the session running in
 * the room now. The room and its session are worked out here from the
 * server clock and the programme; the device only says which room it is.
 * Same access, rate limit and rules as checking into the list directly.
 */
export async function checkInToRoomForUser(actorUserId: string | null, input: unknown, options: CheckInListOptions = {}): Promise<ActionResult<RoomCheckInResultData>> {
  const parsed = roomCheckInSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid input.");
  const { organisationSlug, eventId, trackId, rawInput, rsvpId, force } = parsed.data;
  const ctx = await resolveCheckInListEvent(actorUserId, organisationSlug, eventId, "checkIn", "checkin");
  if (!ctx.ok) return ctx;
  const track = await prisma.eventScheduleTrack.findFirst({ where: { id: trackId, eventId: ctx.event.id }, select: { id: true, name: true } });
  if (!track) return fail("Room not found.");
  const now = Date.now();
  const windows = await loadRoomWindows(ctx.event.id, track.id);
  const running = pickRoomSession(windows, now);
  if (!running) return fail(roomIdleMessage(track.name, nextRoomSession(windows, now)), { code: "NO_SESSION" });
  const list = await prisma.checkInList.findFirst({ where: { id: running.listId, eventId: ctx.event.id, archived: false }, select: { id: true, name: true, eventDay: true } });
  if (!list) return fail(roomIdleMessage(track.name, null), { code: "NO_SESSION" });
  const outcome = await checkRsvpIntoList(ctx, list, { rawInput, rsvpId, force: Boolean(force) }, options.source ?? "online");
  if (!outcome.ok) return outcome;
  if (!outcome.already) revalidateLists(ctx.org.slug, ctx.event.id);
  return { ok: true, data: { ...toListCheckInResult(list, outcome), sessionId: running.sessionId, sessionTitle: running.title } };
}

/* ---------- PIN door station ---------- */

export type StationListEvent = {
  id: string;
  organisationId: string;
  timezone: string;
  dailyCheckIn: boolean;
  startDateTime: Date;
  endDateTime: Date;
  checkInDayStartMinute: number;
  eventGroupId: string | null;
  stationSessionCheckIn: boolean;
  stationCanOverrideCapacity: boolean;
};

/** What the station may open: the organiser's own lists it allows, and rooms when sessions are allowed. */
export async function loadStationListTargets(event: Pick<StationListEvent, "id" | "stationSessionCheckIn">): Promise<{ lists: Array<{ id: string; name: string }>; rooms: SessionRoom[] }> {
  const [lists, rooms] = await Promise.all([
    prisma.checkInList.findMany({ where: { eventId: event.id, sessionId: null, archived: false, stationEnabled: true }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, name: true } }),
    event.stationSessionCheckIn ? loadSessionRooms(event.id) : Promise.resolve([]),
  ]);
  return { lists, rooms };
}

export type StationListCheckIn = {
  listId: string;
  listName: string;
  rsvpId: string;
  /** The guest's name (the station scanned their own ticket or pass). */
  displayName: string;
  alreadyCheckedIn: boolean;
  checkedInAt: string;
  message: string;
  sessionTitle: string | null;
};

const STATION_NO_OVERRIDE = "Guest is on the waitlist. This door station can't check in waitlisted guests; ask an organiser to check them in.";
const STATION_LIST_CLOSED = "This list isn't open at the door station.";

/**
 * A scan at the PIN door station into an allowed list or into the session
 * running in a room. Only a ticket or pass code the station scanned or typed
 * is accepted (never an RSVP id), the target is re-checked against what the
 * organiser allows on every scan, and the waitlist Override follows the
 * station's override switch. The caller has already checked the station
 * proof and its per-device rate limit (app/api/check-in/station/lists).
 */
export async function stationListCheckIn(
  event: StationListEvent,
  target: { listId: string } | { trackId: string },
  input: { rawInput: string; force: boolean },
): Promise<{ ok: true; data: StationListCheckIn } | ReturnType<typeof fail>> {
  let list: { id: string; name: string; eventDay: Date | null } | null = null;
  let sessionTitle: string | null = null;
  if ("listId" in target) {
    list = await prisma.checkInList.findFirst({ where: { id: target.listId, eventId: event.id, sessionId: null, archived: false, stationEnabled: true }, select: { id: true, name: true, eventDay: true } });
    if (!list) return fail(STATION_LIST_CLOSED);
  } else {
    if (!event.stationSessionCheckIn) return fail(STATION_LIST_CLOSED);
    const track = await prisma.eventScheduleTrack.findFirst({ where: { id: target.trackId, eventId: event.id }, select: { id: true, name: true } });
    if (!track) return fail(STATION_LIST_CLOSED);
    const now = Date.now();
    const windows = await loadRoomWindows(event.id, track.id);
    const running = pickRoomSession(windows, now);
    if (!running) return fail(roomIdleMessage(track.name, nextRoomSession(windows, now)), { code: "NO_SESSION" });
    list = await prisma.checkInList.findFirst({ where: { id: running.listId, eventId: event.id, archived: false }, select: { id: true, name: true, eventDay: true } });
    if (!list) return fail(roomIdleMessage(track.name, null), { code: "NO_SESSION" });
    sessionTitle = running.title;
  }
  const force = input.force && event.stationCanOverrideCapacity;
  const outcome = await checkRsvpIntoList({ event, actorUserId: null }, list, { rawInput: input.rawInput, force }, "venue-station");
  if (!outcome.ok) {
    // Without the station's override switch, a waitlisted guest is refused with no Override offered.
    if (outcome.needsForce && !event.stationCanOverrideCapacity) return fail(STATION_NO_OVERRIDE);
    // Like the main station, never say that a code belongs to another event.
    if (outcome.error === "This ticket is not for this event.") return fail("No matching ticket found.");
    return outcome;
  }
  return {
    ok: true,
    data: {
      listId: list.id,
      listName: list.name,
      rsvpId: outcome.rsvp.id,
      // The station scanned this guest's own ticket or pass, so it may show the name (or the email when there is none).
      displayName: stationDisplayName(outcome.rsvp.user?.name?.trim() || outcome.rsvp.guestName, outcome.rsvp.user?.email ?? outcome.rsvp.guestEmail, true),
      alreadyCheckedIn: outcome.already,
      checkedInAt: outcome.checkedInAt.toISOString(),
      message: outcome.message,
      sessionTitle,
    },
  };
}

/** Whether the PIN door station may undo a check-in on this list (the same lists it may check into). */
export async function stationMayUseList(event: Pick<StationListEvent, "id" | "stationSessionCheckIn">, listId: string): Promise<boolean> {
  const list = await prisma.checkInList.findFirst({ where: { id: listId, eventId: event.id, archived: false }, select: { sessionId: true, stationEnabled: true } });
  if (!list) return false;
  return list.sessionId ? event.stationSessionCheckIn : list.stationEnabled;
}
