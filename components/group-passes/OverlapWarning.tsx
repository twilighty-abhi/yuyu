import { Callout } from "@/components/ui/display";
import { findOverlappingActivities, overlapWarningText, type TimedActivity } from "@/lib/activityOverlap";

/**
 * Warns when chosen activities overlap in time (docs/EVENT_GROUPS.md,
 * "Overlapping activities"). Never blocks: the booking is still allowed.
 * Pass only activities (main entry spans the day and is left out).
 */
export function OverlapWarning({ activities, involving }: { activities: ReadonlyArray<TimedActivity>; involving?: ReadonlySet<string> }) {
  // `involving`: only pairs with at least one of these ids (the manage page's newly picked events).
  const pairs = findOverlappingActivities(activities).filter(([a, b]) => !involving || involving.has(a.id) || involving.has(b.id));
  const text = overlapWarningText(pairs);
  if (!text) return null;
  return (
    <Callout tone="warning" role="status">
      {text}
    </Callout>
  );
}
