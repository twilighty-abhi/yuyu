import Link from "next/link";
import { ArrowDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { formatDayShort } from "@/lib/format/datetime";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { percentOf, rowFill, rowTurnout, type OrgAnalyticsSort, type OrgEventRow, type PeriodColumn, type RepeatAttendance } from "@/lib/orgAnalyticsMetrics";

/* Organisation analytics sections. Server components: counts in, markup out. */

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";

/* ---------- Over time ---------- */

export function PeriodChart({ unit, columns }: { unit: "month" | "year"; columns: PeriodColumn[] }) {
  const largest = Math.max(1, ...columns.map((column) => column.going));
  return (
    <section aria-labelledby="org-analytics-time-title" className={card}>
      <div>
        <h2 id="org-analytics-time-title" className="text-h4 text-ink">
          Guests over time
        </h2>
        <p className="text-caption text-ink-muted">
          People going (light) and checked in (dark) per {unit}, by when each event started (UTC).
        </p>
      </div>
      <div aria-hidden className="flex h-44 items-end gap-1 sm:gap-1.5">
        {columns.map((column) => (
          <span key={column.key} title={`${column.label}: ${column.going} going, ${column.checkedIn} checked in, ${column.events} ${column.events === 1 ? "event" : "events"}`} className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
            {column.going > 0 ? <span className="text-[11px] font-semibold tabular-nums text-ink-secondary">{column.going}</span> : null}
            <span className={cn("relative w-full max-w-9 overflow-hidden rounded-md", column.going > 0 ? "bg-accent-soft" : "bg-track")} style={{ height: column.going > 0 ? `max(6px, ${Math.round((column.going / largest) * 80)}%)` : 6 }}>
              {column.going > 0 ? <span className="absolute inset-x-0 bottom-0 bg-accent" style={{ height: `${Math.min(100, Math.round((column.checkedIn / column.going) * 100))}%` }} /> : null}
            </span>
          </span>
        ))}
      </div>
      <div aria-hidden className="flex gap-1 text-[11px] text-ink-muted sm:gap-1.5">
        {columns.map((column, index) => (
          <span key={column.key} className="min-w-0 flex-1 truncate text-center">
            {columns.length <= 12 || index % Math.ceil(columns.length / 12) === 0 ? column.label : ""}
          </span>
        ))}
      </div>
      <table className="sr-only">
        <caption>Guests per {unit}, oldest first</caption>
        <thead>
          <tr>
            <th scope="col">{unit === "month" ? "Month" : "Year"}</th>
            <th scope="col">Events</th>
            <th scope="col">Going</th>
            <th scope="col">Checked in</th>
          </tr>
        </thead>
        <tbody>
          {columns.map((column) => (
            <tr key={column.key}>
              <th scope="row">{column.label}</th>
              <td>{column.events}</td>
              <td>{column.going}</td>
              <td>{column.checkedIn}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/* ---------- Repeat attendance ---------- */

export function RepeatCard({ repeat }: { repeat: RepeatAttendance }) {
  const known = repeat.buckets.reduce((sum, bucket) => sum + (bucket.people ?? 0), 0);
  return (
    <section aria-labelledby="org-analytics-repeat-title" className={card}>
      <div>
        <h2 id="org-analytics-repeat-title" className="text-h4 text-ink">
          People who come back
        </h2>
        <p className="text-caption text-ink-muted">People are told apart by their account or guest email, so these numbers are close, not exact. Crew are left out.</p>
      </div>
      <dl className="grid grid-cols-2 gap-3">
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Had a place at 2 or more events</dt>
          <dd className="font-display text-xl font-extrabold text-ink">
            {repeat.repeat}
            {repeat.repeatShare != null ? <span className="ml-1.5 text-sm font-semibold text-ink-muted">{repeat.repeatShare}% of {repeat.people}</span> : null}
          </dd>
        </div>
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Checked in at 2 or more</dt>
          <dd className="font-display text-xl font-extrabold text-ink">{repeat.cameBack}</dd>
        </div>
      </dl>
      <ul className="flex flex-col gap-3">
        {repeat.buckets.map((bucket) => (
          <li key={bucket.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
            <span className="text-sm font-semibold text-ink">{bucket.label}</span>
            <span className="text-right text-sm">{bucket.people == null ? <span className="text-ink-muted">fewer than 5</span> : <strong className="text-ink">{bucket.people}</strong>}</span>
            <span aria-hidden className="col-span-2 block h-2 w-full overflow-hidden rounded-full bg-track">
              <span className="block h-full rounded-full bg-primary" style={{ width: `${bucket.people ? Math.max(2, percentOf(bucket.people, known) ?? 0) : 0}%` }} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ---------- Events table ---------- */

const SORT_LABELS: Record<OrgAnalyticsSort, string> = { date: "Date", going: "Going", turnout: "Turnout", fill: "Full", feedback: "Feedback" };

function SortHeader({ sort, current, href, className }: { sort: OrgAnalyticsSort; current: OrgAnalyticsSort; href: (sort: OrgAnalyticsSort) => string; className?: string }) {
  const active = sort === current;
  return (
    <TH className={className} aria-sort={active ? "descending" : "none"}>
      <Link href={href(sort)} scroll={false} className={cn("inline-flex items-center gap-1 underline-offset-4 hover:underline", active && "text-ink")}>
        {SORT_LABELS[sort]}
        {active ? <ArrowDown aria-hidden className="size-3.5" /> : null}
      </Link>
    </TH>
  );
}

export function EventsTable({ rows, total, sort, sortHref, orgSlug, now }: { rows: OrgEventRow[]; total: number; sort: OrgAnalyticsSort; sortHref: (sort: OrgAnalyticsSort) => string; orgSlug: string; now: Date }) {
  const percent = (value: number | null) => (value == null ? "—" : `${value}%`);
  return (
    <section aria-labelledby="org-analytics-events-title" className="flex flex-col gap-3">
      <div>
        <h2 id="org-analytics-events-title" className="text-h4 text-ink">
          Every event
        </h2>
        <p className="text-caption text-ink-muted">
          {rows.length < total ? `The first ${rows.length} of ${total}; the CSV has them all. ` : ""}Choose a column to sort by it. Turnout is the share of people going who were checked in; Full is the share of places taken.
        </p>
      </div>
      <Table label="Every event">
        <THead>
          <tr>
            <SortHeader sort="date" current={sort} href={sortHref} />
            <TH>Event</TH>
            <SortHeader sort="going" current={sort} href={sortHref} className="text-right" />
            <TH className="text-right">Checked in</TH>
            <SortHeader sort="turnout" current={sort} href={sortHref} className="text-right" />
            <SortHeader sort="fill" current={sort} href={sortHref} className="text-right" />
            <SortHeader sort="feedback" current={sort} href={sortHref} className="text-right" />
          </tr>
        </THead>
        <TBody>
          {rows.map((row) => (
            <TR key={`${row.kind}:${row.id}`}>
              <TD className="whitespace-nowrap">{formatDayShort(row.start, row.timeZone)}</TD>
              <TD className="min-w-48">
                {row.kind === "event" ? (
                  <Link href={`/dashboard/${orgSlug}/event/${row.id}?tab=analytics`} className="font-semibold text-ink underline-offset-4 hover:underline">
                    {row.title}
                  </Link>
                ) : (
                  <span className="font-semibold text-ink">{row.title}</span>
                )}
                {row.kind === "occurrence" ? <span className="ml-2 text-caption text-ink-muted">Series date</span> : row.end > now ? <span className="ml-2 text-caption text-ink-muted">In progress</span> : null}
              </TD>
              <TD className="text-right tabular-nums">{row.going}</TD>
              <TD className="text-right tabular-nums">{row.checkedIn}</TD>
              <TD className="text-right tabular-nums">{percent(rowTurnout(row, now))}</TD>
              <TD className="text-right tabular-nums">{percent(rowFill(row))}</TD>
              <TD className="text-right tabular-nums">{row.feedback ?? "—"}</TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </section>
  );
}
