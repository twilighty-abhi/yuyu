import Link from "next/link";
import { formatDayShort } from "@/lib/format/datetime";
import { TOP_TURNOUT_MIN_GOING, type GroupSummary, type TopEntry, type TopEvents } from "@/lib/orgAnalytics/compare";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { card, CardTitle, fmt, percent } from "@/components/org-analytics/OrgAnalyticsSections";

/* Events tab and overview comparisons: top events and per-group tables. Counts in, markup out. */

function TopList({ title, entries, orgSlug, format }: { title: string; entries: TopEntry[]; orgSlug: string; format: (value: number) => string }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-semibold text-ink-secondary">{title}</h3>
      {entries.length === 0 ? (
        <p className="text-caption text-ink-muted">Nothing to rank yet.</p>
      ) : (
        <ol className="flex flex-col gap-1.5">
          {entries.map((entry) => (
            <li key={`${entry.kind}:${entry.id}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3 text-sm">
              <span className="min-w-0 truncate">
                {entry.kind === "event" ? (
                  <Link href={`/dashboard/${orgSlug}/event/${entry.id}?tab=analytics`} className="font-semibold text-ink underline-offset-4 hover:underline">
                    {entry.title}
                  </Link>
                ) : (
                  <span className="font-semibold text-ink">{entry.title}</span>
                )}
                <span className="ml-1.5 text-caption text-ink-muted">{formatDayShort(entry.start, entry.timeZone)}</span>
              </span>
              <strong className="tabular-nums text-ink">{format(entry.value)}</strong>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function TopEventsCard({ top, orgSlug, held }: { top: TopEvents; orgSlug: string; held: boolean }) {
  return (
    <section aria-labelledby="org-analytics-top-title" className={card}>
      <CardTitle id="org-analytics-top-title" title="Top events">
        {held ? `Best turnout counts finished events with at least ${TOP_TURNOUT_MIN_GOING} people going.` : "By what happened in the period."}
      </CardTitle>
      <div className="grid gap-5 sm:grid-cols-2">
        <TopList title="Most people going" entries={top.going} orgSlug={orgSlug} format={fmt} />
        {held ? <TopList title="Best turnout" entries={top.turnout} orgSlug={orgSlug} format={(value) => `${value}%`} /> : null}
        {held ? <TopList title="Fullest" entries={top.fill} orgSlug={orgSlug} format={(value) => `${value}%`} /> : null}
        <TopList title="Most feedback" entries={top.feedback} orgSlug={orgSlug} format={fmt} />
      </div>
    </section>
  );
}

export function GroupTable({ id, title, caption, groups, firstColumn, held }: { id: string; title: string; caption: string; groups: GroupSummary[]; firstColumn: string; held: boolean }) {
  if (groups.length === 0) return null;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <CardTitle id={id} title={title}>
        {caption}
      </CardTitle>
      <Table label={title}>
        <THead>
          <tr>
            <TH>{firstColumn}</TH>
            <TH className="text-right">Events</TH>
            <TH className="text-right">Going</TH>
            <TH className="text-right">Checked in</TH>
            {held ? <TH className="text-right">Turnout</TH> : null}
            {held ? <TH className="text-right">Average full</TH> : null}
            {held ? <TH className="text-right">Feedback rate</TH> : null}
          </tr>
        </THead>
        <TBody>
          {groups.map((group) => (
            <TR key={group.key}>
              <TD className="max-w-56 truncate font-semibold text-ink" title={group.label}>
                {group.label}
              </TD>
              <TD className="text-right tabular-nums">{fmt(group.events)}</TD>
              <TD className="text-right tabular-nums">{fmt(group.going)}</TD>
              <TD className="text-right tabular-nums">{fmt(group.checkedIn)}</TD>
              {held ? <TD className="text-right tabular-nums">{percent(group.turnout)}</TD> : null}
              {held ? <TD className="text-right tabular-nums">{percent(group.fill)}</TD> : null}
              {held ? <TD className="text-right tabular-nums">{percent(group.feedbackRate)}</TD> : null}
            </TR>
          ))}
        </TBody>
      </Table>
    </section>
  );
}
