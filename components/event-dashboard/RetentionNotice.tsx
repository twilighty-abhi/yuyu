import { ShieldCheck } from "lucide-react";
import { formatDate } from "@/lib/format/datetime";
import { getEventRetention } from "@/lib/retention/settings";
import { STAGE_LABELS } from "@/lib/retention/policy";

/**
 * The event dashboard's retention line (docs/RETENTION.md): when the
 * organisation's retention policy (or the event's shorter period) will
 * remove guests' personal details, or when it did. Nothing when no policy
 * applies. Shown to people who handle the guest list.
 */
export async function RetentionNotice({ organisationId, eventId, timezone, now }: { organisationId: string; eventId: string; timezone: string; now: Date }) {
  const retention = await getEventRetention(organisationId, eventId, now);
  if (!retention) return null;
  const { next, schedule, progress } = retention;
  let message: string;
  if (next) {
    const guests = schedule.find((item) => item.stage === "guests" && !item.removedAt);
    // Answers due the same day as everything else need no separate mention.
    message = next.stage === "guests" || (guests && guests.removeOn.getTime() <= next.removeOn.getTime())
      ? `Personal details will be removed on ${formatDate(next.removeOn, timezone)}.`
      : `${STAGE_LABELS[next.stage]} will be removed on ${formatDate(next.removeOn, timezone)}${guests ? `, other personal details on ${formatDate(guests.removeOn, timezone)}` : ""}.`;
    message += guests ? " Download anything you need before then; certificates stop working once names are removed." : " Download anything you need before then.";
  } else if (progress.guestsRemovedAt) {
    message = `Guests' personal details were removed on ${formatDate(progress.guestsRemovedAt, timezone)} under the retention policy. Counts and check-ins are kept.`;
  } else {
    return null;
  }
  return (
    <div role="status" className="flex items-start gap-3 rounded-lg border border-line bg-subtle px-4 py-3 text-body-ui text-ink" data-testid="retention-notice">
      <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-muted" />
      <p className="min-w-0 flex-1">{message}</p>
    </div>
  );
}
