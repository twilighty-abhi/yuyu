import Link from "next/link";
import { ArrowDown, ArrowDownRight, ArrowRight, ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { formatDayShort } from "@/lib/format/datetime";
import { Chip } from "@/components/ui/display";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { deltaWords, guardSmall, percentOf, rowFill, rowTurnout, type Delta, type OrgEventRow, type PeriodColumn, type RepeatAttendance } from "@/lib/orgAnalyticsMetrics";
import type { BucketUnit, OrgAnalyticsBasis, OrgAnalyticsSort } from "@/lib/orgAnalytics/filters";

/* Organisation analytics sections. Server components: counts in, markup out. */

export const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";
export const fmt = (value: number) => value.toLocaleString("en-GB");
export const percent = (value: number | null) => (value == null ? "—" : `${value}%`);

export function CardTitle({ id, title, children }: { id: string; title: string; children?: ReactNode }) {
  return (
    <div>
      <h2 id={id} className="text-h4 text-ink">
        {title}
      </h2>
      {children ? <p className="text-caption text-ink-muted">{children}</p> : null}
    </div>
  );
}

/** A comparison under a key number: an arrow and words, never colour alone. */
export function DeltaNote({ delta, label }: { delta: Delta | null | undefined; label: string }) {
  if (delta === undefined) return null;
  if (delta === null) return <span className="mt-1 block text-caption text-ink-muted">Too few to compare</span>;
  const Icon = delta.direction === "up" ? ArrowUpRight : delta.direction === "down" ? ArrowDownRight : ArrowRight;
  const amount = delta.direction === "same" ? "No change" : `${delta.value > 0 ? "+" : "−"}${Math.abs(delta.value)}${delta.kind === "relative" ? "%" : delta.value === 1 || delta.value === -1 ? " pt" : " pts"}`;
  return (
    <span className="mt-1 flex items-center gap-1 text-caption font-semibold text-ink-secondary" data-testid="org-analytics-delta">
      <Icon aria-hidden className="size-3.5" />
      <span aria-hidden>{amount}</span>
      <span className="sr-only">{deltaWords(delta)}</span>
      <span className="font-normal text-ink-muted">vs {label}</span>
    </span>
  );
}

/* ---------- Bar charts ---------- */

const UNIT_LABELS: Record<BucketUnit, string> = { day: "day", week: "week", month: "month", year: "year" };

export type BarColumn = { key: string; label: string; value: number; inner?: number; title: string; cells: Array<string | number> };

/**
 * A CSS bar chart with a screen-reader table. `inner` draws a darker part
 * inside the bar (checked in within going).
 */
export function BarChart({ id, title, caption, unit, timeZone, columns, headers }: { id: string; title: string; caption: ReactNode; unit: BucketUnit; timeZone: string; columns: BarColumn[]; headers: string[] }) {
  const largest = Math.max(1, ...columns.map((column) => column.value));
  const unitLabel = UNIT_LABELS[unit];
  return (
    <section aria-labelledby={id} className={card}>
      <CardTitle id={id} title={title}>
        {caption}
      </CardTitle>
      <div aria-hidden className="flex h-44 items-end gap-1 sm:gap-1.5">
        {columns.map((column) => (
          <span key={column.key} title={column.title} className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
            {column.value > 0 && columns.length <= 24 ? <span className="text-[11px] font-semibold tabular-nums text-ink-secondary">{column.value}</span> : null}
            <span className={cn("relative w-full max-w-9 overflow-hidden rounded-md", column.value > 0 ? "bg-accent-soft" : "bg-track")} style={{ height: column.value > 0 ? `max(6px, ${Math.round((column.value / largest) * 80)}%)` : 6 }}>
              {column.value > 0 && column.inner != null ? <span className="absolute inset-x-0 bottom-0 bg-accent" style={{ height: `${Math.min(100, Math.round((column.inner / column.value) * 100))}%` }} /> : null}
            </span>
          </span>
        ))}
      </div>
      <div aria-hidden className="flex gap-1 text-[11px] text-ink-muted sm:gap-1.5">
        {columns.map((column, index) => (
          <span key={column.key} className="min-w-0 flex-1 whitespace-nowrap text-center">
            {columns.length <= 8 || index % Math.ceil(columns.length / 6) === 0 ? column.label : ""}
          </span>
        ))}
      </div>
      <table className="sr-only">
        <caption>
          {title} per {unitLabel}, oldest first ({timeZone})
        </caption>
        <thead>
          <tr>
            <th scope="col">{unitLabel[0]!.toUpperCase() + unitLabel.slice(1)}</th>
            {headers.map((header) => (
              <th key={header} scope="col">
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {columns.map((column) => (
            <tr key={column.key}>
              <th scope="row">{column.label}</th>
              {column.cells.map((value, index) => (
                <td key={index}>{value}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** Guests over time for events held in the period: going (light) and checked in (dark) per bucket of the start. */
export function PeriodChart({ unit, columns, timeZone }: { unit: BucketUnit; columns: PeriodColumn[]; timeZone: string }) {
  return (
    <BarChart
      id="org-analytics-time-title"
      title="Guests over time"
      caption={`People going (light) and checked in (dark) per ${UNIT_LABELS[unit]}, by when each event started (${timeZone}).`}
      unit={unit}
      timeZone={timeZone}
      headers={["Events", "Going", "Checked in", "No-show rate", "Feedback rate"]}
      columns={columns.map((column) => ({
        key: column.key,
        label: column.label,
        value: column.going,
        inner: column.checkedIn,
        title: `${column.label}: ${column.going} going, ${column.checkedIn} checked in, ${column.events} ${column.events === 1 ? "event" : "events"}`,
        cells: [column.events, column.going, column.checkedIn, percent(column.noShowRate), percent(column.feedbackRate)],
      }))}
    />
  );
}

/* ---------- Repeat attendance ---------- */

export function RepeatCard({ repeat }: { repeat: RepeatAttendance }) {
  const known = repeat.buckets.reduce((sum, bucket) => sum + (bucket.people ?? 0), 0);
  const repeatShown = guardSmall(repeat.repeat);
  const cameBack = guardSmall(repeat.cameBack);
  return (
    <section aria-labelledby="org-analytics-repeat-title" className={card}>
      <CardTitle id="org-analytics-repeat-title" title="People who come back">
        People are told apart by their account or guest email, so these numbers are close, not exact. Crew are always left out.
      </CardTitle>
      <dl className="grid grid-cols-2 gap-3">
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Had a place at 2 or more events</dt>
          <dd className="font-display text-xl font-extrabold text-ink">
            {repeatShown == null ? <span className="text-base text-ink-muted">fewer than 5</span> : fmt(repeatShown)}
            {repeatShown != null && repeat.repeatShare != null ? <span className="ml-1.5 text-sm font-semibold text-ink-muted">{repeat.repeatShare}% of {fmt(repeat.people)}</span> : null}
          </dd>
        </div>
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Checked in at 2 or more</dt>
          <dd className="font-display text-xl font-extrabold text-ink">{cameBack == null ? <span className="text-base text-ink-muted">fewer than 5</span> : fmt(cameBack)}</dd>
        </div>
      </dl>
      <ul className="flex flex-col gap-3">
        {repeat.buckets.map((bucket) => (
          <li key={bucket.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
            <span className="text-sm font-semibold text-ink">{bucket.label}</span>
            <span className="text-right text-sm">{bucket.people == null ? <span className="text-ink-muted">{bucket.masked === "complement" ? "hidden" : "fewer than 5"}</span> : <strong className="text-ink">{fmt(bucket.people)}</strong>}</span>
            <span aria-hidden className="col-span-2 block h-2 w-full overflow-hidden rounded-full bg-track">
              <span className="block h-full rounded-full bg-primary" style={{ width: `${bucket.people ? Math.max(2, percentOf(bucket.people, known) ?? 0) : 0}%` }} />
            </span>
          </li>
        ))}
      </ul>
      {repeat.buckets.some((bucket) => bucket.masked === "complement") ? <p className="text-caption text-ink-muted">A number is hidden when, with the total, it would give away a group of fewer than 5.</p> : null}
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

export function EventsTable({
  rows,
  total,
  sort,
  sortHref,
  orgSlug,
  now,
  basis,
}: {
  rows: OrgEventRow[];
  total: number;
  sort: OrgAnalyticsSort;
  sortHref: (sort: OrgAnalyticsSort) => string;
  orgSlug: string;
  now: Date;
  basis: OrgAnalyticsBasis;
}) {
  const held = basis === "held";
  return (
    <section aria-labelledby="org-analytics-events-title" className="flex flex-col gap-3">
      <div>
        <h2 id="org-analytics-events-title" className="text-h4 text-ink">
          Every event
        </h2>
        <p className="text-caption text-ink-muted">
          {rows.length < total ? `The first ${rows.length} of ${total}; the CSV has them all. ` : ""}
          {held
            ? "Choose a column to sort by it. Turnout is the share of people going who were checked in; Full is the share of places taken (crew left out)."
            : "Events with sign-ups or check-ins in the period. Sign-ups, going and checked in count only what happened in the period."}
        </p>
      </div>
      <Table label="Every event">
        <THead>
          <tr>
            <SortHeader sort="date" current={sort} href={sortHref} />
            <TH>Event</TH>
            {held ? null : <TH className="text-right">Sign-ups in period</TH>}
            <SortHeader sort="going" current={sort} href={sortHref} className="text-right" />
            <TH className="text-right">Checked in</TH>
            {held ? <SortHeader sort="turnout" current={sort} href={sortHref} className="text-right" /> : null}
            {held ? <SortHeader sort="fill" current={sort} href={sortHref} className="text-right" /> : null}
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
                {row.kind === "occurrence" ? (
                  <span className="ml-2 text-caption text-ink-muted">Series date</span>
                ) : row.start > now ? (
                  <Chip size="sm" tone="outline" className="ml-2">
                    Upcoming
                  </Chip>
                ) : row.end > now ? (
                  <span className="ml-2 text-caption text-ink-muted">In progress</span>
                ) : null}
              </TD>
              {held ? null : <TD className="text-right tabular-nums">{row.responded}</TD>}
              <TD className="text-right tabular-nums">{row.going}</TD>
              <TD className="text-right tabular-nums">{row.checkedIn}</TD>
              {held ? <TD className="text-right tabular-nums">{percent(rowTurnout(row, now))}</TD> : null}
              {held ? <TD className="text-right tabular-nums">{percent(rowFill(row))}</TD> : null}
              <TD className="text-right tabular-nums">{row.feedback ?? "—"}</TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </section>
  );
}
