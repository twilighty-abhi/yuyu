export type EventProgramSession = {
  id: string;
  trackId?: string | null;
  startDateTime: Date;
  endDateTime: Date;
  sortOrder: number;
  delayMinutes: number;
};

/**
 * Planned times remain immutable. A session's `delayMinutes` is how late it
 * runs (it overran); the lateness carries to the next sessions of the same
 * programme track, but only as far as it really reaches: a session starts at
 * the later of its planned time and the previous session's effective end. A
 * break or the night between two days absorbs a delay, so a 45-minute overrun
 * at the end of day 1 doesn't move day 2's first session. Sessions that
 * overlap their predecessor (planned in parallel within one track) carry the
 * previous lateness unchanged.
 */
export function effectiveEventProgram<T extends EventProgramSession>(sessions: T[]) {
  const previousByTrack = new Map<string, { plannedEnd: number; lateMinutes: number }>();
  return [...sessions]
    .sort((a, b) => a.startDateTime.getTime() - b.startDateTime.getTime() || a.sortOrder - b.sortOrder)
    .map((session) => {
      // Existing rows created before the live-delay migration may not expose
      // the new field until their database migration has been applied.
      const delayMinutes = Number.isFinite(session.delayMinutes) ? session.delayMinutes : 0;
      const trackId = session.trackId || "legacy-default-track";
      const cumulativeDelayMinutes = carriedLateness(previousByTrack.get(trackId), session.startDateTime.getTime());
      const effectiveStartDateTime = new Date(
        session.startDateTime.getTime() + cumulativeDelayMinutes * 60_000,
      );
      const effectiveEndDateTime = new Date(
        session.endDateTime.getTime() + cumulativeDelayMinutes * 60_000,
      );
      const result = {
        ...session,
        delayMinutes,
        cumulativeDelayMinutes,
        effectiveStartDateTime,
        effectiveEndDateTime,
      };
      previousByTrack.set(trackId, { plannedEnd: session.endDateTime.getTime(), lateMinutes: cumulativeDelayMinutes + delayMinutes });
      return result;
    });
}

/**
 * Minutes a session starts late, given the previous session in its track:
 * that session's lateness at its end, less the planned gap between them.
 * Equivalent to `max(plannedStart, previousEffectiveEnd) - plannedStart`.
 */
export function carriedLateness(previous: { plannedEnd: number; lateMinutes: number } | undefined, plannedStart: number) {
  if (!previous || previous.lateMinutes <= 0) return 0;
  const gapMinutes = Math.max(0, (plannedStart - previous.plannedEnd) / 60_000);
  return Math.max(0, Math.round(previous.lateMinutes - gapMinutes));
}

export function conflictingTrackSessionIds<T extends Pick<EventProgramSession, "id" | "trackId" | "startDateTime" | "endDateTime">>(sessions: T[]) {
  const conflicts = new Set<string>();
  const byTrack = new Map<string, T[]>();
  for (const session of sessions) {
    const trackId = session.trackId || "legacy-default-track";
    byTrack.set(trackId, [...(byTrack.get(trackId) ?? []), session]);
  }
  for (const sessionsInTrack of byTrack.values()) {
    const ordered = [...sessionsInTrack].sort(
      (a, b) => a.startDateTime.getTime() - b.startDateTime.getTime(),
    );
    for (let index = 0; index < ordered.length; index += 1) {
      for (let next = index + 1; next < ordered.length; next += 1) {
        const current = ordered[index]!;
        const candidate = ordered[next]!;
        if (candidate.startDateTime >= current.endDateTime) break;
        conflicts.add(current.id);
        conflicts.add(candidate.id);
      }
    }
  }
  return conflicts;
}
