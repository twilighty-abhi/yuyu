import type { FollowerGrowth } from "@/lib/core/followers";
import { card, CardTitle, fmt } from "@/components/org-analytics/OrgAnalyticsSections";

/*
 * Followers (docs/FOLLOWERS.md): how many people follow the organisation and
 * how that grew. Counts only, never who. The months count people who still
 * follow, by the month they started (someone who unfollowed is not counted).
 */

const MONTH = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });

function monthLabel(month: string) {
  const [year, index] = month.split("-").map(Number);
  return MONTH.format(new Date(Date.UTC(year!, index! - 1, 1)));
}

export function FollowersCard({ growth }: { growth: FollowerGrowth }) {
  const peak = Math.max(1, ...growth.months.map((month) => month.count));
  return (
    <section aria-labelledby="org-followers-title" className={card} data-testid="org-followers-card">
      <CardTitle id="org-followers-title" title="Followers">
        People who get an email when you tell followers about a new event. You never see who follows.
      </CardTitle>
      <dl className="grid grid-cols-2 gap-3">
        <div className="rounded-lg bg-subtle px-3 py-2.5">
          <dt className="text-caption text-ink-muted">Following now</dt>
          <dd className="text-h3 tabular-nums text-ink">{fmt(growth.total)}</dd>
        </div>
        <div className="rounded-lg bg-subtle px-3 py-2.5">
          <dt className="text-caption text-ink-muted">New in the last 30 days</dt>
          <dd className="text-h3 tabular-nums text-ink">{fmt(growth.last30Days)}</dd>
        </div>
      </dl>
      {growth.total > 0 ? (
        <>
          <ol className="flex h-24 items-end gap-1.5" aria-hidden>
            {growth.months.map((month) => (
              <li key={month.month} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
                <span className="block w-full rounded-t bg-primary" style={{ height: `${month.count ? Math.max(4, Math.round((month.count / peak) * 100)) : 0}%` }} />
                <span className="text-[10px] text-ink-muted">{monthLabel(month.month)}</span>
              </li>
            ))}
          </ol>
          <p className="sr-only">
            New followers by month, oldest first: {growth.months.map((month) => `${monthLabel(month.month)} ${month.count}`).join(", ")}.
          </p>
          <p className="text-caption text-ink-muted">By the month people started following; people who stopped aren&rsquo;t counted.</p>
        </>
      ) : null}
    </section>
  );
}
