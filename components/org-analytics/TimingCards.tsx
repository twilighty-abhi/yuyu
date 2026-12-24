import { cn } from "@/lib/cn";
import { guardSmall, suppressSplit, type BucketPlan, type MaskedCount } from "@/lib/orgAnalyticsMetrics";
import { LEAD_TIME_BUCKETS, type HeatmapCell, type LeadTime } from "@/lib/orgAnalytics";
import type { WeekdayPerformance } from "@/lib/orgAnalytics/compare";
import type { SeriesColumn } from "@/lib/orgAnalytics/load";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { BarList } from "@/components/org-analytics/AudienceCards";
import { BarChart, card, CardTitle, fmt, percent } from "@/components/org-analytics/OrgAnalyticsSections";

/*
 * Timing tab cards: when people sign up, how far ahead, and which start
 * days work. With the children filter on, every heatmap cell and lead-time
 * bucket under 5 is hidden.
 */

export function SignupsChart({ plan, columns, timeZone, title, caption }: { plan: BucketPlan; columns: SeriesColumn[]; timeZone: string; title: string; caption: string }) {
  return (
    <BarChart
      id="org-analytics-signups-title"
      title={title}
      caption={caption}
      unit={plan.unit}
      timeZone={timeZone}
      headers={["Registrations", "Confirmed", "Check-ins"]}
      columns={columns.map((column) => ({
        key: column.key,
        label: column.label,
        value: column.registrations,
        inner: column.going,
        title: `${column.label}: ${column.registrations} ${column.registrations === 1 ? "registration" : "registrations"}, ${column.going} confirmed, ${column.checkedIn} check-ins`,
        cells: [column.registrations, column.going, column.checkedIn],
      }))}
    />
  );
}

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** Registrations by weekday and hour, as a 7×24 grid with a screen-reader table. */
export function HeatmapCard({ cells, timeZone, hideSmall }: { cells: HeatmapCell[]; timeZone: string; hideSmall: boolean }) {
  const grid = DAYS.map(() => Array.from({ length: 24 }, () => 0));
  for (const cell of cells) if (cell.weekday >= 1 && cell.weekday <= 7 && cell.hour >= 0 && cell.hour < 24) grid[cell.weekday - 1]![cell.hour]! += cell.count;
  const shown = grid.map((row) => row.map((count) => (hideSmall ? guardSmall(count) : count)));
  const largest = Math.max(1, ...shown.flat().map((value) => value ?? 0));
  const total = cells.reduce((sum, cell) => sum + cell.count, 0);
  return (
    <section aria-labelledby="org-analytics-heatmap-title" className={card}>
      <CardTitle id="org-analytics-heatmap-title" title="When people sign up">
        Registrations by day of the week and hour they were made ({timeZone}). Darker means more.
        {hideSmall ? " Hours with fewer than 5 are hidden." : ""}
      </CardTitle>
      {total === 0 ? (
        <p className="text-sm text-ink-muted">No registrations to show.</p>
      ) : (
        <div aria-hidden className="overflow-x-auto">
          <div className="grid min-w-[36rem] grid-cols-[2.5rem_repeat(24,minmax(0,1fr))] gap-[2px] text-[10px] text-ink-muted">
            <span />
            {Array.from({ length: 24 }, (_, hour) => (
              <span key={hour} className="text-center">
                {hour % 3 === 0 ? hour : ""}
              </span>
            ))}
            {shown.map((row, day) => (
              <div key={DAYS[day]} className="contents">
                <span className="pr-1 text-right leading-5">{DAYS[day]}</span>
                {row.map((value, hour) => (
                  <span
                    key={hour}
                    title={`${DAY_NAMES[day]} ${String(hour).padStart(2, "0")}:00: ${value == null ? "fewer than 5" : value}`}
                    className={cn("h-5 rounded-[3px]", value ? "bg-primary" : "bg-track")}
                    style={value ? { opacity: Math.max(0.15, value / largest) } : undefined}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
      <table className="sr-only">
        <caption>Registrations by weekday and hour ({timeZone})</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            {Array.from({ length: 24 }, (_, hour) => (
              <th key={hour} scope="col">
                {String(hour).padStart(2, "0")}:00
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((row, day) => (
            <tr key={DAYS[day]}>
              <th scope="row">{DAY_NAMES[day]}</th>
              {row.map((value, hour) => (
                <td key={hour}>{value == null ? "fewer than 5" : value}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function medianText(seconds: number | null): string {
  if (seconds == null) return "—";
  if (seconds < 0) return "after the start";
  const days = seconds / 86_400;
  if (days < 1) return `${Math.max(1, Math.round(seconds / 3600))} hours before`;
  return `${Math.round(days)} ${Math.round(days) === 1 ? "day" : "days"} before`;
}

export function LeadTimeCard({ leadTime, hideSmall }: { leadTime: LeadTime; hideSmall: boolean }) {
  const masked: MaskedCount[] = hideSmall ? suppressSplit(leadTime.counts) : leadTime.counts.map((value) => ({ value, masked: null }));
  return (
    <section aria-labelledby="org-analytics-lead-title" className={card}>
      <CardTitle id="org-analytics-lead-title" title="How far ahead people sign up">
        Time from taking a confirmed place to the start of the event or series date. Crew left out.
      </CardTitle>
      {leadTime.total === 0 ? (
        <p className="text-sm text-ink-muted">No confirmed places to show.</p>
      ) : (
        <>
          <p className="text-sm text-ink-secondary">
            Half of people signed up at least <strong className="text-ink">{medianText(leadTime.median)}</strong>.
          </p>
          <BarList label="Sign-ups by time before the start" items={LEAD_TIME_BUCKETS.map((label, index) => ({ label, count: masked[index]! }))} />
        </>
      )}
    </section>
  );
}

export function WeekdayCard({ weekdays }: { weekdays: WeekdayPerformance[] }) {
  const any = weekdays.some((day) => day.events > 0);
  return (
    <section aria-labelledby="org-analytics-weekday-title" className="flex flex-col gap-3">
      <CardTitle id="org-analytics-weekday-title" title="Which start days work">
        Finished events by the weekday they started on, in each event&apos;s own time zone.
      </CardTitle>
      {any ? (
        <Table label="Finished events by start weekday">
          <THead>
            <tr>
              <TH>Weekday</TH>
              <TH className="text-right">Events</TH>
              <TH className="text-right">Average going</TH>
              <TH className="text-right">Turnout</TH>
            </tr>
          </THead>
          <TBody>
            {weekdays.map((day) => (
              <TR key={day.weekday}>
                <TD>{day.weekday}</TD>
                <TD className="text-right tabular-nums">{fmt(day.events)}</TD>
                <TD className="text-right tabular-nums">{day.averageGoing == null ? "—" : fmt(day.averageGoing)}</TD>
                <TD className="text-right tabular-nums">{percent(day.turnout)}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      ) : (
        <p className="text-sm text-ink-muted">No finished events in this period yet.</p>
      )}
    </section>
  );
}
