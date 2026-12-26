import { z } from "@/lib/zod";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { CHECK_IN_LIST_NAME_MAX, MAX_SESSION_CHECK_IN_LISTS } from "@/lib/checkInLists";

/*
 * Session check-in (docs/SESSION_CHECK_IN.md; roadmap 4.2): pure helpers
 * shared by the server (lib/core/sessionCheckIn.ts), the check-in desk and the
 * PIN door station. No database access and no Node-only modules, so it is
 * safe in client components and unit tests.
 *
 * A session list is an ordinary custom check-in list with `sessionId` set.
 * In Yuyu a programme track is the room, stage or stream (docs/DECISIONS.md,
 * 2026-12-25), so "room mode" works on a track.
 */

/** Room mode opens a session's check-in this many minutes before its live start. */
export const ROOM_LEAD_MINUTES = 15;

/** Session lists per event, at most (organisers' own lists have their own cap of 30). */
export { MAX_SESSION_CHECK_IN_LISTS };

/** How often an open room-mode screen asks for fresh programme times (delays), in milliseconds. */
export const ROOM_REFRESH_MS = 60_000;

/**
 * A session list's name: the session's title, cut to the list-name limit
 * (the `CheckInList_name_shape` CHECK: trimmed, 1 to 60 characters).
 * Control characters, which a title may not hold but a list name must not,
 * become spaces.
 */
export function sessionListName(title: string): string {
  const clean = title.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();
  const cut = clean.length > CHECK_IN_LIST_NAME_MAX ? `${clean.slice(0, CHECK_IN_LIST_NAME_MAX - 1).trimEnd()}…` : clean;
  return cut || "Session";
}

export type RoomSourceSession = {
  id: string;
  trackId: string;
  title: string;
  startDateTime: Date;
  endDateTime: Date;
  sortOrder: number;
  delayMinutes: number;
};

/** A session as room mode sees it: live times and the window in which scans go to it. */
export type RoomSessionWindow = {
  sessionId: string;
  trackId: string;
  title: string;
  /** Live start (planned start moved by earlier overruns in the track), ISO. */
  start: string;
  /** Live end, including this session's own overrun, ISO. */
  end: string;
  /** When room mode starts sending scans here: `ROOM_LEAD_MINUTES` before the live start, ISO. */
  opens: string;
};

/**
 * Live windows for every session given (the caller passes one event's
 * published sessions; tracks are kept apart). Delays carry through a track
 * as on the programme page (lib/eventProgram.ts), and a session that runs
 * over stays open until it really ends, like the "Now and next" screen.
 */
export function roomSessionWindows(sessions: readonly RoomSourceSession[]): RoomSessionWindow[] {
  return effectiveEventProgram([...sessions]).map((session) => {
    const start = session.effectiveStartDateTime.getTime();
    const end = session.effectiveEndDateTime.getTime() + Math.max(0, session.delayMinutes) * 60_000;
    return {
      sessionId: session.id,
      trackId: session.trackId,
      title: session.title,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      opens: new Date(start - ROOM_LEAD_MINUTES * 60_000).toISOString(),
    };
  });
}

/**
 * Which session of one room takes a scan at `now` (milliseconds): one whose
 * window (from `ROOM_LEAD_MINUTES` before its live start to its live end)
 * holds `now`. When two windows overlap (the next session's lead-in while the
 * previous one finishes, or two sessions planned at once) the one that starts
 * latest wins: someone walking in at 09:50 is there for the 10:00 session.
 * Ties go to the earlier session id, so the choice never depends on order.
 * Returns null when nothing is open.
 */
export function pickRoomSession<T extends Pick<RoomSessionWindow, "sessionId" | "start" | "end" | "opens">>(windows: readonly T[], now: number): T | null {
  let best: T | null = null;
  for (const window of windows) {
    if (Date.parse(window.opens) > now || Date.parse(window.end) <= now) continue;
    if (!best) {
      best = window;
      continue;
    }
    const start = Date.parse(window.start);
    const bestStart = Date.parse(best.start);
    if (start > bestStart || (start === bestStart && window.sessionId < best.sessionId)) best = window;
  }
  return best;
}

/** The next session to open in a room after `now`, or null. */
export function nextRoomSession<T extends Pick<RoomSessionWindow, "sessionId" | "opens">>(windows: readonly T[], now: number): T | null {
  let next: T | null = null;
  for (const window of windows) {
    const opens = Date.parse(window.opens);
    if (opens <= now) continue;
    if (!next || opens < Date.parse(next.opens) || (opens === Date.parse(next.opens) && window.sessionId < next.sessionId)) next = window;
  }
  return next;
}

export type SessionListOption = {
  listId: string;
  sessionId: string;
  title: string;
  trackId: string;
  trackName: string;
  trackSortOrder: number;
  /** Live start, ISO. */
  start: string;
};

export type SessionListGroup = { trackId: string; trackName: string; options: SessionListOption[] };

/**
 * The desk's session picker: session lists grouped by room (track order),
 * and by start time inside each room.
 */
export function groupSessionListsByRoom(options: readonly SessionListOption[]): SessionListGroup[] {
  const groups = new Map<string, SessionListGroup & { sortOrder: number }>();
  for (const option of options) {
    const group = groups.get(option.trackId) ?? { trackId: option.trackId, trackName: option.trackName, sortOrder: option.trackSortOrder, options: [] };
    group.options.push(option);
    groups.set(option.trackId, group);
  }
  return [...groups.values()]
    .sort((a, b) => a.sortOrder - b.sortOrder || a.trackName.localeCompare(b.trackName) || a.trackId.localeCompare(b.trackId))
    .map(({ trackId, trackName, options: list }) => ({
      trackId,
      trackName,
      options: [...list].sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.title.localeCompare(b.title) || a.listId.localeCompare(b.listId)),
    }));
}

/** "Nothing is running in Main Hall right now." with the next session when there is one. */
export function roomIdleMessage(roomName: string, next: { title: string } | null): string {
  return next ? `Nothing is open in ${roomName} right now. Next: ${next.title}.` : `Nothing is open in ${roomName} right now.`;
}

const id = z.string().trim().min(1).max(128);
const target = { organisationSlug: z.string().trim().min(1).max(120), eventId: id };

/** The lists and rooms a signed-in check-in device can open (the mobile API). */
export const checkInDeskListsSchema = z.object(target).strict();

/** "Track attendance at sessions" on the Check-in tab. */
export const sessionCheckInSettingSchema = z.object({ ...target, enabled: z.boolean() }).strict();

/** "Door station can check in to sessions" (room mode at the station). */
export const stationSessionCheckInSettingSchema = z.object({ ...target, enabled: z.boolean() }).strict();

/** "Allow at the door station" on one of the organiser's own lists. */
export const checkInListStationSchema = z.object({ ...target, listId: id, stationEnabled: z.boolean() }).strict();

/** A room-mode scan or search pick at the signed-in desk. Exactly one of `rawInput` and `rsvpId`. */
export const roomCheckInSchema = z
  .object({
    ...target,
    trackId: id,
    rawInput: z.string().trim().min(1).max(2048).optional(),
    rsvpId: id.optional(),
    force: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Boolean(value.rawInput) !== Boolean(value.rsvpId), { message: "Scan a ticket or choose a guest." });
