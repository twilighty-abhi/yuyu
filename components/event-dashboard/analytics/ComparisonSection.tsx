import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadEventComparison } from "@/lib/eventDashboard/benchmarks";
import { formatDate } from "@/lib/format/datetime";
import { card, CardHeading } from "./AnalyticsSections";
import {
  COMPARISON_DAYS,
  compareRateWords,
  comparisonDayLabel,
  comparisonHeadline,
  feedbackRateOf,
  poolLabel,
  turnoutOf,
  USUAL_MIN_EVENTS,
  type EventBenchmark,
  type UsualBenchmark,
} from "./benchmarks";

/*
 * "Compared with your other events" on the event Analytics tab. Other
 * events' titles and counts are organisation-wide information, so this card
 * is for organisation owners and admins only (a collaborator's grant covers
 * this event alone). Counts come from lib/eventDashboard/benchmarks.ts.
 */

type Column = { key: string; heading: string; detail?: string };
type Cell = number | string | null;

function show(value: Cell, suffix = ""): string {
  return value == null ? "—" : `${value}${suffix}`;
}

export async function ComparisonSection({ ctx }: { ctx: EventDashboardContext }) {
  const { event, organisation, permissions, now } = ctx;
  if (!permissions.isAdmin) return null;
  const comparison = await loadEventComparison(organisation.id, event, now);
  if (!comparison) return null;
  const { current, previous, usual, pool, daysOut } = comparison;
  const started = daysOut == null;
  const ended = event.endDateTime.getTime() < now.getTime();
  const checkInStarted = current.checkedIn > 0 || ended;
  const headline = comparisonHeadline({ current, previous, usual, started, daysOut: daysOut ?? 0 });
  const turnout = turnoutOf(current);
  const turnoutWords = checkInStarted && usual ? compareRateWords(turnout, usual.turnout) : null;
  const turnoutLine = turnoutWords && usual?.turnout != null ? `Turnout is ${turnout}%, ${turnoutWords} your usual ${usual.turnout}%.` : null;

  const columns: Column[] = [
    { key: "current", heading: "This event" },
    ...(previous ? [{ key: "previous", heading: "Last event", detail: `${previous.title} · ${formatDate(previous.start, event.timezone)}` }] : []),
    ...(usual ? [{ key: "usual", heading: "Your usual", detail: `median of ${usual.events} events` }] : []),
  ];
  const pick = (getCurrent: (row: EventBenchmark) => Cell, getUsual: (row: UsualBenchmark) => Cell): Cell[] => [
    getCurrent(current),
    ...(previous ? [getCurrent(previous)] : []),
    ...(usual ? [getUsual(usual)] : []),
  ];
  const rows: Array<{ key: string; label: string; cells: Cell[]; suffix?: string }> = [];
  if (!started) {
    rows.push({
      key: "same-point",
      label: daysOut === 0 ? "Registrations at this point (the day of the event)" : `Registrations at this point (${daysOut} ${daysOut === 1 ? "day" : "days"} before)`,
      cells: pick((row) => row.atSamePoint, (row) => row.atSamePoint),
    });
  }
  for (const day of COMPARISON_DAYS) {
    rows.push({ key: `d${day}`, label: `Registrations ${comparisonDayLabel(day).toLowerCase()}`, cells: pick((row) => row.atDays[day], (row) => row.atDays[day]) });
  }
  if (started) rows.push({ key: "going", label: "Going", cells: pick((row) => row.going, (row) => row.going) });
  if (checkInStarted) rows.push({ key: "turnout", label: "Turnout", cells: pick(turnoutOf, (row) => row.turnout), suffix: "%" });
  if (ended) rows.push({ key: "feedback", label: "Feedback, per person checked in", cells: pick(feedbackRateOf, (row) => row.feedbackRate), suffix: "%" });

  return (
    <section aria-labelledby="analytics-compare-title" className={card}>
      <CardHeading id="analytics-compare-title" title="Compared with your other events">
        Set against {poolLabel(pool)} that have finished. Registrations are current ones (cancelled sign-ups are not kept), without crew and walk-ins.
        {usual ? "" : ` Your usual shows once there are ${USUAL_MIN_EVENTS} finished events to compare.`}
      </CardHeading>
      {headline || turnoutLine ? <p className="text-body-ui text-ink-secondary">{[headline, turnoutLine].filter(Boolean).join(" ")}</p> : null}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[28rem] text-sm">
          <caption className="sr-only">This event compared with {poolLabel(pool)}</caption>
          <thead>
            <tr className="border-b border-line text-left align-bottom">
              <th scope="col" className="py-2 pr-3 font-semibold text-ink-secondary">
                <span className="sr-only">Measure</span>
              </th>
              {columns.map((column) => (
                <th key={column.key} scope="col" className="px-3 py-2 text-right font-semibold text-ink">
                  {column.heading}
                  {column.detail ? <span className="block max-w-48 truncate text-caption font-normal text-ink-muted" title={column.detail}>{column.detail}</span> : null}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row" className="py-2 pr-3 text-left font-normal text-ink-secondary">
                  {row.label}
                </th>
                {row.cells.map((cell, index) => (
                  <td key={columns[index]!.key} className={`px-3 py-2 text-right tabular-nums ${index === 0 ? "font-semibold text-ink" : "text-ink-secondary"}`}>
                    {show(cell, row.suffix)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-caption text-ink-muted">A dash means the point is still ahead or there is nothing to compare yet.</p>
    </section>
  );
}
