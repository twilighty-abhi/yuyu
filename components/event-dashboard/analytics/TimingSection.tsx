import { cn } from "@/lib/cn";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadRsvpStatusCounts } from "@/lib/eventDashboard/data";
import { loadLeadTime, loadSignupHeatmap, loadSignupPace, type SignupPace } from "@/lib/eventDashboard/timing";
import { formatDate } from "@/lib/format/datetime";
import { Bar, card, CardHeading, plural } from "./AnalyticsSections";
import {
  FORECAST_MIN_ACTIVE_DAYS,
  FORECAST_MIN_SIGNUPS,
  forecastFill,
  heatLevel,
  heatmapSentence,
  hourLabel,
  hourRangeLabel,
  leadDaysLabel,
  leadTimeBuckets,
  perDayLabel,
  signupHeatmap,
  WEEKDAYS,
  WEEKDAYS_SHORT,
  type FillForecast,
  type LeadBucket,
  type SignupHeatmap,
} from "./timing";

/*
 * "When people sign up" on the event Analytics tab: a weekday × hour
 * heatmap, how far ahead people sign up (with turnout per group once
 * check-in starts), and the recent pace with a fill estimate before the
 * start. The panel has already checked `canViewAnalytics`; every number is a
 * count from lib/eventDashboard/timing.ts.
 */

const CURRENT_ONLY = "Current registrations only: cancelled sign-ups are not kept, so they are not counted.";

/** Heat steps from empty to busiest; ink at rising strength so it works in light and dark mode. */
const HEAT_TONE = ["bg-track", "bg-primary/15", "bg-primary/35", "bg-primary/60", "bg-primary"] as const;

export async function TimingSection({ ctx }: { ctx: EventDashboardContext }) {
  const { event, now } = ctx;
  const started = now.getTime() >= event.startDateTime.getTime();
  // TEAM events fill capacity in units, which a per-person pace can't project.
  const forecastable = !started && event.registrationMode !== "TEAM";
  const [heatRows, lead, pace, counts] = await Promise.all([
    loadSignupHeatmap(event.id, event.timezone),
    loadLeadTime(event.id, event.startDateTime),
    forecastable ? loadSignupPace(event.id, now, event.timezone) : null,
    loadRsvpStatusCounts(event.id),
  ]);
  const heatmap = signupHeatmap(heatRows);
  const leadTime = leadTimeBuckets(lead.days);
  if (!heatmap && !leadTime) return null;
  // Crew never take a place (docs/CREW.md).
  const placesTaken = counts.confirmed - counts.crew;
  const full = event.capacity != null && event.capacity > 0 && placesTaken >= event.capacity;
  const forecast = pace ? forecastFill({ placesTaken, capacity: event.capacity, lastWeek: pace.lastWeek, activeDays: pace.activeDays, start: event.startDateTime, now }) : null;

  return (
    <>
      {heatmap ? <SignupHeatmapCard heatmap={heatmap} timeZone={event.timezone} /> : null}
      {leadTime || pace ? (
        <div className="grid gap-5 lg:grid-cols-2">
          {leadTime ? <LeadTimeCard buckets={leadTime.buckets} total={leadTime.total} medianDays={lead.medianDays} showTurnout={counts.checkedIn > 0} /> : null}
          {pace ? <PaceCard pace={pace} forecast={forecast} full={full} timeZone={event.timezone} /> : null}
        </div>
      ) : null}
    </>
  );
}

function SignupHeatmapCard({ heatmap, timeZone }: { heatmap: SignupHeatmap; timeZone: string }) {
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  return (
    <section aria-labelledby="analytics-heatmap-title" className={card}>
      <CardHeading id="analytics-heatmap-title" title="Day and hour of sign-ups">
        When in the week people signed up, in the event&apos;s timezone ({timeZone}). Crew, walk-ins and children registered with a parent are left out. {CURRENT_ONLY}
      </CardHeading>
      <p className="text-body-ui text-ink-secondary">{heatmapSentence(heatmap)}</p>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Sign-ups counted</dt>
          <dd className="font-display text-xl font-extrabold text-ink">{heatmap.total}</dd>
        </div>
        {heatmap.topWeekday ? (
          <div className="flex flex-col-reverse gap-0.5">
            <dt className="text-caption text-ink-muted">Busiest day · {plural(heatmap.topWeekday.count, "sign-up")}</dt>
            <dd className="font-display text-xl font-extrabold text-ink">{WEEKDAYS[heatmap.topWeekday.weekday]}</dd>
          </div>
        ) : null}
        {heatmap.topHour ? (
          <div className="flex flex-col-reverse gap-0.5">
            <dt className="text-caption text-ink-muted">Busiest hour · {plural(heatmap.topHour.count, "sign-up")}</dt>
            <dd className="font-display text-xl font-extrabold text-ink">{hourRangeLabel(heatmap.topHour.hour)}</dd>
          </div>
        ) : null}
      </dl>
      <div className="overflow-x-auto pb-1">
        <table className="w-full min-w-[34rem] table-fixed border-separate border-spacing-[3px] text-[11px]">
          <caption className="sr-only">Sign-ups by weekday (rows) and hour of the day (columns), in the event&apos;s timezone</caption>
          <colgroup>
            <col className="w-10" />
          </colgroup>
          <thead>
            <tr>
              <td />
              {hours.map((hour) => (
                <th key={hour} scope="col" className="whitespace-nowrap text-left font-normal text-ink-muted">
                  {hour % 6 === 0 ? hourLabel(hour) : <span className="sr-only">{hourLabel(hour)}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {heatmap.cells.map((row, weekday) => (
              <tr key={weekday}>
                <th scope="row" className="pr-1 text-left font-semibold text-ink-secondary">
                  <span aria-hidden>{WEEKDAYS_SHORT[weekday]}</span>
                  <span className="sr-only">{WEEKDAYS[weekday]}</span>
                </th>
                {row.map((count, hour) => (
                  <td key={hour} title={`${WEEKDAYS[weekday]}, ${hourRangeLabel(hour)}: ${plural(count, "sign-up")}`} className={cn("h-5 rounded-[3px]", HEAT_TONE[heatLevel(count, heatmap.max)])}>
                    <span className="sr-only">{count}</span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div aria-hidden className="flex items-center gap-1.5 text-[11px] text-ink-muted">
        <span>Fewer</span>
        {HEAT_TONE.map((tone) => (
          <span key={tone} className={cn("size-3 rounded-[3px]", tone)} />
        ))}
        <span>More · busiest hour {heatmap.max}</span>
      </div>
    </section>
  );
}

function LeadTimeCard({ buckets, total, medianDays, showTurnout }: { buckets: LeadBucket[]; total: number; medianDays: number | null; showTurnout: boolean }) {
  return (
    <section aria-labelledby="analytics-lead-title" className={card}>
      <CardHeading id="analytics-lead-title" title="How far ahead people sign up">
        Time between signing up and the start, over {plural(total, "sign-up")}. Crew, walk-ins and children registered with a parent are left out. {CURRENT_ONLY}
      </CardHeading>
      {medianDays != null ? <p className="text-body-ui text-ink-secondary">Half of the sign-ups came at least {leadDaysLabel(medianDays)} before the start.</p> : null}
      <ul className="flex flex-col gap-3.5">
        {buckets.map((bucket) => (
          <li key={bucket.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
            <span className="text-sm font-semibold text-ink">{bucket.label}</span>
            <span className="text-right text-sm tabular-nums">
              <strong className="text-ink">{bucket.count}</strong>
              <span className="text-ink-muted"> · {Math.round(bucket.share * 100)}%</span>
              {showTurnout && bucket.turnout != null ? <span className="text-ink-muted"> · {bucket.turnout}% came</span> : null}
            </span>
            <Bar share={bucket.share} tone="bg-accent" className="col-span-2 h-2" />
          </li>
        ))}
      </ul>
      {showTurnout ? <p className="text-caption text-ink-muted">&ldquo;Came&rdquo; is the share of people going in each group who were checked in.</p> : null}
    </section>
  );
}

function forecastSentence(forecast: FillForecast, timeZone: string): string {
  if (forecast.kind === "full-by") return `At this pace the event will be full around ${formatDate(forecast.date, timeZone)}.`;
  if (forecast.capacity != null) return `At this pace about ${forecast.projected} of ${forecast.capacity} places will be taken by the start.`;
  return `At this pace about ${forecast.projected} people will be going by the start.`;
}

function PaceCard({ pace, forecast, full, timeZone }: { pace: SignupPace; forecast: FillForecast | null; full: boolean; timeZone: string }) {
  return (
    <section aria-labelledby="analytics-pace-title" className={card}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <CardHeading id="analytics-pace-title" title="Sign-up pace">
          Places taken over the last 7 days. Crew are left out. {CURRENT_ONLY}
        </CardHeading>
        {forecast ? <span className="rounded-full bg-muted px-2.5 py-0.5 text-caption font-semibold text-ink-secondary">Estimate</span> : null}
      </div>
      <dl className="grid grid-cols-2 gap-3">
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Places taken in the last 7 days</dt>
          <dd className="font-display text-xl font-extrabold text-ink">{pace.lastWeek}</dd>
        </div>
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Days with sign-ups</dt>
          <dd className="font-display text-xl font-extrabold text-ink">{pace.activeDays} of 7</dd>
        </div>
      </dl>
      {forecast ? (
        <>
          <p className="text-body-ui text-ink-secondary">
            {forecastSentence(forecast, timeZone)} That is {perDayLabel(forecast.perDay)}.
          </p>
          <p className="text-caption text-ink-muted">An estimate: a straight line from the last 7 days, not a promise. Cancellations and late surges change it.</p>
        </>
      ) : (
        <p className="text-body-ui text-ink-secondary">
          {full
            ? "All places are taken."
            : `Not enough recent sign-ups for an estimate yet. It needs at least ${FORECAST_MIN_SIGNUPS} places taken and sign-ups on ${FORECAST_MIN_ACTIVE_DAYS} of the last 7 days.`}
        </p>
      )}
    </section>
  );
}
