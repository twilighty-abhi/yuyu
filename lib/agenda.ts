/*
 * Personal agenda helpers shared by the server and the browser
 * (docs/FEATURES.md, "Personal agenda"). Nothing here touches the database.
 */

/** The most session ids one "keep my stars" request may carry. */
export const AGENDA_IMPORT_LIMIT = 200;

/** A programme session as the agenda shows it, at its live times (delays included). */
export type AgendaSession = {
  id: string;
  slug: string;
  title: string;
  type: string;
  trackName: string;
  /** Live start and end, ISO strings (planned times plus the carried delay). */
  start: string;
  end: string;
  /** Minutes the session runs late (lib/eventProgram.ts `cumulativeDelayMinutes`). */
  delayMinutes: number;
  /**
   * Minutes this session itself overran (the organiser's live delay on it,
   * lib/eventProgram.ts `delayMinutes`). `end` stays the programme page's end;
   * clash checks add this so a session's own overrun meets other tracks.
   */
  overrunMinutes: number;
  speakers: string[];
};

type Timed = { id: string; start: string | Date; end: string | Date; overrunMinutes?: number };

const time = (value: string | Date) => (typeof value === "string" ? Date.parse(value) : value.getTime());

/** When a session really finishes for clash checks: its live end plus its own overrun. */
function clashEnd(session: Timed) {
  const overrun = Number.isFinite(session.overrunMinutes) ? Math.max(0, session.overrunMinutes!) : 0;
  return time(session.end) + overrun * 60_000;
}

/**
 * Starred sessions that overlap in time, by session id: each id maps to the
 * other starred sessions it clashes with, in start order. Sessions that only
 * touch (one ends as the next starts) do not clash. Pass live times so a
 * delay that pushes one session into the next shows as a clash; a session's
 * own overrun (`overrunMinutes`) extends its end here, so it also clashes
 * with sessions in other tracks that start before it really finishes.
 */
export function agendaClashes(sessions: readonly Timed[]): Map<string, string[]> {
  const ordered = [...sessions]
    .filter((session) => Number.isFinite(time(session.start)) && Number.isFinite(time(session.end)))
    .sort((a, b) => time(a.start) - time(b.start) || a.id.localeCompare(b.id));
  const clashes = new Map<string, string[]>();
  for (let index = 0; index < ordered.length; index += 1) {
    const current = ordered[index]!;
    for (let next = index + 1; next < ordered.length; next += 1) {
      const candidate = ordered[next]!;
      if (time(candidate.start) >= clashEnd(current)) break;
      clashes.set(current.id, [...(clashes.get(current.id) ?? []), candidate.id]);
      clashes.set(candidate.id, [...(clashes.get(candidate.id) ?? []), current.id]);
    }
  }
  // Each list is already in start order: earlier sessions are added while the
  // outer loop reaches them, later ones afterwards.
  return clashes;
}

/** Browser storage key for stars made before registering, per event (same shape as the saved-ticket key). */
export function localAgendaKey(orgSlug: string, eventSlug: string) {
  return `yuyu:agenda:${orgSlug}:e:${eventSlug}`;
}

/** Browser storage key of a ticket saved after registering here (components/rsvp/RsvpForm.tsx). */
export function savedTicketKey(orgSlug: string, eventSlug: string) {
  return `yuyu:rsvp:${orgSlug}:e:${eventSlug}`;
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Parse stored local stars defensively: a list of plausible session ids, deduplicated and capped. */
export function parseLocalAgenda(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    const list = Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray((value as { sessions?: unknown }).sessions) ? (value as { sessions: unknown[] }).sessions : [];
    return [...new Set(list.filter((item): item is string => typeof item === "string" && SESSION_ID.test(item)))].slice(0, AGENDA_IMPORT_LIMIT);
  } catch {
    return [];
  }
}

export function serialiseLocalAgenda(sessionIds: readonly string[]) {
  return JSON.stringify({ sessions: [...new Set(sessionIds)].slice(0, AGENDA_IMPORT_LIMIT) });
}

/** "1 starred", "142 starred". */
export function starredCountLabel(count: number) {
  return `${count.toLocaleString("en")} starred`;
}
