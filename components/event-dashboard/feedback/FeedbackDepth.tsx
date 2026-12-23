import { cn } from "@/lib/cn";
import type { ChoiceSummary, SignupTimeline } from "@/components/event-dashboard/analytics/metrics";

/*
 * Presentational pieces of the Feedback → Responses card: responses per day
 * and choice-question counts. Everything arrives pre-aggregated and
 * anonymous from lib/eventDashboard/feedback.ts; typed-in answers are a
 * count ("Other"), never shown here.
 */

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

/** Responses per day (or per few days on long spans), in the event's time zone, with an sr-only table. */
export function FeedbackTimeline({ timeline }: { timeline: SignupTimeline }) {
  const { columns, intervalDays, largest } = timeline;
  const unit = intervalDays === 1 ? "day" : `${intervalDays} days`;
  const middle = Math.floor((columns.length - 1) / 2);
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-label text-ink">Responses by {unit}</h3>
      <div aria-hidden className="flex h-24 items-end gap-1 sm:gap-1.5">
        {columns.map((column, index) => (
          <span key={index} title={`${column.label}: ${plural(column.count, "response")}`} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
            {column.count > 0 ? <span className="text-[11px] font-semibold tabular-nums text-ink-secondary">{column.count}</span> : null}
            <span
              className={cn("w-full max-w-8 rounded-full", column.count > 0 ? "bg-brand-marigold" : "bg-track")}
              style={{ height: column.count > 0 ? `max(6px, ${Math.round((column.count / largest) * 70)}%)` : 6 }}
            />
          </span>
        ))}
      </div>
      <div aria-hidden className="grid grid-cols-3 gap-2 text-[11px] text-ink-muted">
        <span>{columns[0]!.label}</span>
        <span className="text-center">{columns.length > 2 ? columns[middle]!.label : ""}</span>
        <span className="text-right">{columns.length > 1 ? columns[columns.length - 1]!.label : ""}</span>
      </div>
      <table className="sr-only">
        <caption>Feedback responses per {unit}, oldest first</caption>
        <thead>
          <tr>
            <th scope="col">Period</th>
            <th scope="col">Responses</th>
          </tr>
        </thead>
        <tbody>
          {columns.map((column, index) => (
            <tr key={index}>
              <th scope="row">{column.label}</th>
              <td>{column.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Choice questions that are not ratings: one bar per option, measured against people who answered (or picks). */
export function FeedbackChoices({ choices }: { choices: ChoiceSummary[] }) {
  return (
    <>
      {choices.map((question) => (
        <div key={question.id} className="flex flex-col gap-2">
          <h3 className="text-label text-ink wrap-anywhere">
            {question.label}
            <span className="block text-caption font-normal text-ink-muted">
              {plural(question.answered, "person", "people")} answered{question.type === "MULTI_SELECT" ? " · they could pick more than one" : ""}
            </span>
          </h3>
          <ul className="flex flex-col gap-2.5">
            {question.choices.map((choice) => {
              const share = question.whole > 0 ? Math.min(1, choice.count / question.whole) : 0;
              const percent = question.whole > 0 ? Math.min(100, Math.round((choice.count / question.whole) * 100)) : 0;
              return (
                <li key={choice.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1">
                  <span className="min-w-0 truncate text-sm text-ink-secondary" title={choice.label}>
                    {choice.label}
                  </span>
                  <span className="text-right text-sm tabular-nums">
                    <strong className="text-ink">{choice.count}</strong>
                    <span className="text-ink-muted"> · {percent}%</span>
                  </span>
                  <span aria-hidden className="col-span-2 block h-2 w-full overflow-hidden rounded-full bg-track">
                    <span className="block h-full rounded-full bg-primary" style={{ width: `${share > 0 ? Math.max(2, Math.round(share * 100)) : 0}%` }} />
                  </span>
                </li>
              );
            })}
          </ul>
          {question.choices.some((choice) => choice.label === "Other") ? <p className="text-caption text-ink-muted">Typed-in answers are counted as &ldquo;Other&rdquo;; read them in the individual responses.</p> : null}
        </div>
      ))}
    </>
  );
}
