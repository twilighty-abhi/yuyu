/*
 * "Now and next" venue screen (docs/FEATURES.md, "Now and next screen").
 *
 * Pure helpers shared by the server (building the screen's data) and the
 * browser (working out what is running at this second between polls). No
 * database access and no Node-only modules: safe in a client bundle.
 */

import { effectiveEventProgram } from "@/lib/eventProgram";

/** How often a screen asks for fresh data, in milliseconds. */
export const NOW_SCREEN_POLL_MS = 30_000;

/** Longest notice an organiser can set; the database CHECK matches. */
export const NOW_SCREEN_NOTICE_MAX = 200;

/** Upcoming sessions sent per track: the running one plus a few next. */
export const NOW_SCREEN_SESSIONS_PER_TRACK = 4;

/** `?track=` / `?room=` values read from one address, and their length. */
export const NOW_SCREEN_MAX_FILTERS = 10;
export const NOW_SCREEN_MAX_FILTER_LENGTH = 120;

export type NowScreenSession = {
  id: string;
  title: string;
  type: string;
  speakers: string[];
  /**
   * Live times, ISO strings: the planned times moved by earlier overruns in
   * the track, and the end also by this session's own overrun (its live
   * delay is how late it finishes; docs/FEATURES.md, "Live delays").
   */
  start: string;
  end: string;
  /** Planned start, ISO string, so a late session can show both. */
  plannedStart: string;
  /** Minutes this session starts late because of an earlier overrun. */
  lateMinutes: number;
  /** Minutes this session itself runs over (finishes late). */
  overrunMinutes: number;
};

export type NowScreenTrack = {
  id: string;
  name: string;
  /** Sessions that have not ended yet, by effective start, at most a few. */
  sessions: NowScreenSession[];
};

/**
 * Everything a screen shows. Deliberately small: public programme fields
 * only (titles, types, published speakers' names, times), never anything
 * about registrations, people or links.
 */
export type NowScreenData = {
  event: { title: string; timezone: string; start: string; end: string };
  notice: string | null;
  /** True when `?track=` or `?room=` narrowed the tracks. */
  filtered: boolean;
  tracks: NowScreenTrack[];
};

export type NowScreenFilters = { tracks: string[]; rooms: string[] };

/**
 * Reads `?track=` and `?room=` (each may repeat). Values are trimmed,
 * lower-cased for matching, de-duplicated, and capped in count and length,
 * so an address can't make the server do unbounded work.
 */
export function parseNowScreenFilters(params: URLSearchParams | Record<string, string | string[] | undefined>): NowScreenFilters {
  const read = (name: string) => {
    const raw = params instanceof URLSearchParams
      ? params.getAll(name)
      : ([] as string[]).concat(params[name] ?? []);
    const values = new Set<string>();
    for (const value of raw) {
      const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().toLowerCase();
      if (clean && clean.length <= NOW_SCREEN_MAX_FILTER_LENGTH) values.add(clean);
      if (values.size >= NOW_SCREEN_MAX_FILTERS) break;
    }
    return [...values];
  };
  return { tracks: read("track"), rooms: read("room") };
}

/** The same filters as a query string (with a leading `?`), or "" for none. */
export function nowScreenFilterQuery(filters: NowScreenFilters): string {
  const params = new URLSearchParams();
  for (const track of filters.tracks) params.append("track", track);
  for (const room of filters.rooms) params.append("room", room);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/**
 * Whether a track passes the filters. In Yuyu a track *is* the room, stage
 * or stream (docs/DECISIONS.md, 2026-12-25), so `?track=` matches a track's
 * id or name and `?room=` its name, both ignoring case. Several values, of
 * either kind, show every track that matches any of them.
 */
export function trackMatchesFilters(track: { id: string; name: string }, filters: NowScreenFilters): boolean {
  if (filters.tracks.length === 0 && filters.rooms.length === 0) return true;
  const name = track.name.trim().toLowerCase();
  return filters.tracks.some((value) => value === track.id.toLowerCase() || value === name)
    || filters.rooms.some((value) => value === name);
}

export type NowScreenSourceTrack = {
  id: string;
  name: string;
  sessions: Array<{
    id: string;
    trackId: string;
    title: string;
    type: string;
    startDateTime: Date;
    endDateTime: Date;
    sortOrder: number;
    delayMinutes: number;
    speakerNames: string[];
  }>;
};

/**
 * Builds the screen's data from published sessions (the caller selects only
 * those) at `now`: live delays applied per track as on the programme page
 * (and a session that runs over shown running until it really ends),
 * finished sessions dropped, and a few upcoming ones kept per track. Tracks
 * without any published session are left out; a track whose sessions are all
 * over stays, with none, so the screen can say so.
 */
export function buildNowScreenData(input: {
  event: { title: string; timezone: string; startDateTime: Date; endDateTime: Date };
  notice: string;
  tracks: NowScreenSourceTrack[];
  filters: NowScreenFilters;
  now: Date;
}): NowScreenData {
  const nowMs = input.now.getTime();
  const filtered = input.filters.tracks.length > 0 || input.filters.rooms.length > 0;
  const tracks = input.tracks
    .filter((track) => track.sessions.length > 0 && trackMatchesFilters(track, input.filters))
    .map((track) => ({
      id: track.id,
      name: track.name,
      sessions: effectiveEventProgram(track.sessions)
        .map((session) => ({ ...session, liveEnd: session.effectiveEndDateTime.getTime() + Math.max(0, session.delayMinutes) * 60_000 }))
        .filter((session) => session.liveEnd > nowMs)
        .sort((a, b) => a.effectiveStartDateTime.getTime() - b.effectiveStartDateTime.getTime() || a.sortOrder - b.sortOrder)
        .slice(0, NOW_SCREEN_SESSIONS_PER_TRACK)
        .map((session) => ({
          id: session.id,
          title: session.title,
          type: session.type,
          speakers: session.speakerNames,
          start: session.effectiveStartDateTime.toISOString(),
          end: new Date(session.liveEnd).toISOString(),
          plannedStart: session.startDateTime.toISOString(),
          lateMinutes: session.cumulativeDelayMinutes,
          overrunMinutes: Math.max(0, session.delayMinutes),
        })),
    }));
  const notice = input.notice.trim();
  return {
    event: {
      title: input.event.title,
      timezone: input.event.timezone,
      start: input.event.startDateTime.toISOString(),
      end: input.event.endDateTime.toISOString(),
    },
    notice: notice ? notice : null,
    filtered,
    tracks,
  };
}

/**
 * What one track shows at `now` (milliseconds): the session running now (the
 * earliest-starting one if two overlap) with how far through it is, and the
 * next session to start after now. Computed in the browser every second, so
 * a screen moves on at the right moment between polls.
 */
export function nowAndNext(sessions: NowScreenSession[], now: number) {
  let current: NowScreenSession | null = null;
  let next: NowScreenSession | null = null;
  for (const session of sessions) {
    const start = Date.parse(session.start);
    const end = Date.parse(session.end);
    if (end <= now) continue;
    if (start <= now) {
      if (!current) current = session;
    } else if (!next || start < Date.parse(next.start)) {
      next = session;
    }
  }
  const progress = current ? sessionProgress(current, now) : null;
  return { current, next, progress };
}

/** Share of a session that has passed at `now`, from 0 to 1. */
export function sessionProgress(session: Pick<NowScreenSession, "start" | "end">, now: number): number {
  const start = Date.parse(session.start);
  const end = Date.parse(session.end);
  if (!(end > start)) return 1;
  return Math.min(1, Math.max(0, (now - start) / (end - start)));
}

/** Whole minutes from `now` until `iso` (at least 0, rounded up). */
export function minutesUntil(iso: string, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(iso) - now) / 60_000));
}

/**
 * A notice as stored: one line (line breaks and other control characters
 * become spaces, runs of spaces collapse), trimmed. Length is checked by the
 * caller's schema after this.
 */
export function normaliseNowScreenNotice(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim();
}
