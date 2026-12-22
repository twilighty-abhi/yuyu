/*
 * Overlap warnings for event-group activities (docs/EVENT_GROUPS.md,
 * "Overlapping activities"). When someone chooses two activities whose times
 * overlap, the group registration form and the manage page warn them, but
 * the booking is still allowed. Pure and isomorphic.
 *
 * Times are compared as instants, so events in different time zones compare
 * correctly. Intervals are half-open: one activity ending exactly when the
 * next starts is not an overlap. A multi-day or day-long activity is simply a
 * long interval and overlaps everything inside it.
 */

export type TimedActivity = {
  id: string;
  title: string;
  startDateTime: Date | string;
  endDateTime: Date | string;
};

export type ActivityOverlap = [TimedActivity, TimedActivity];

function bounds(event: TimedActivity): [number, number] | null {
  const start = new Date(event.startDateTime).getTime();
  const end = new Date(event.endDateTime).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return [start, Math.max(start, end)];
}

/** Whether two activities share any moment. Touching ends (end == start) don't overlap. */
export function activitiesOverlap(a: TimedActivity, b: TimedActivity): boolean {
  const x = bounds(a);
  const y = bounds(b);
  if (!x || !y) return false;
  return x[0] < y[1] && y[0] < x[1];
}

/**
 * Every overlapping pair among `activities`, by start time, each pair once.
 * Duplicate ids count once.
 */
export function findOverlappingActivities(activities: ReadonlyArray<TimedActivity>): ActivityOverlap[] {
  const seen = new Set<string>();
  const unique = activities.filter((event) => (seen.has(event.id) ? false : (seen.add(event.id), true)));
  const sorted = [...unique].sort((a, b) => new Date(a.startDateTime).getTime() - new Date(b.startDateTime).getTime() || a.id.localeCompare(b.id));
  const pairs: ActivityOverlap[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      if (activitiesOverlap(sorted[i]!, sorted[j]!)) pairs.push([sorted[i]!, sorted[j]!]);
    }
  }
  return pairs;
}

/** The warning text for overlapping pairs, or null when there are none. */
export function overlapWarningText(pairs: ReadonlyArray<ActivityOverlap>): string | null {
  if (pairs.length === 0) return null;
  const [a, b] = pairs[0]!;
  const first = `“${a.title}” and “${b.title}” overlap in time`;
  const more = pairs.length - 1;
  return more === 0
    ? `${first}. You can still choose both, but you may not be able to attend all of each.`
    : `${first}, and ${more} other ${more === 1 ? "pair does" : "pairs do"} too. You can still choose them, but you may not be able to attend all of each.`;
}
