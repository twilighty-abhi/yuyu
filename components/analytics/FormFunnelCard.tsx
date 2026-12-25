import { cn } from "@/lib/cn";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { loadEventFormFunnel, loadGroupFormFunnel, type FormFunnel, type FormFunnelStep } from "@/lib/formAnalytics/read";

/*
 * "Registration form" (docs/FEATURES.md): how the registration form on the
 * public event page is used, counted per browser tab without cookies and
 * without answers. A server component; FormFunnelCard takes counts in and
 * gives markup out, so organisation analytics can reuse it with a range, and
 * an event group's dashboard page shows its group form (docs/EVENT_GROUPS.md).
 */

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";
const STEP_TONE: Record<FormFunnelStep["key"], string> = {
  views: "bg-ink-muted",
  opened: "bg-primary",
  started: "bg-accent",
  submitted: "bg-brand-marigold",
  registered: "bg-success-solid",
};

const format = (value: number) => value.toLocaleString("en-GB");

function dayLabel(day: string) {
  const [, month, date] = day.split("-");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${Number(date)} ${months[Number(month) - 1]}`;
}

export type FormFunnelScope = "event" | "group" | "organisation";

function caption(scope: FormFunnelScope) {
  if (scope === "event") return "How the registration form on this event's public page is used";
  if (scope === "group") return "How the registration form on this group's public page is used";
  return "How the registration forms on these events' public pages are used";
}

export function FormFunnelCard({ funnel, scope, countingOff }: { funnel: FormFunnel; scope: FormFunnelScope; countingOff: boolean }) {
  const group = scope === "group";
  const first = Math.max(1, ...funnel.steps.map((step) => step.value));
  const largestDay = Math.max(1, ...funnel.days.map((day) => day.started));
  const refusedParts = [
    funnel.refused.closed ? `${format(funnel.refused.closed)} registration closed` : null,
    funnel.refused.invalid ? `${format(funnel.refused.invalid)} a problem with an answer` : null,
    funnel.refused.limited ? `${format(funnel.refused.limited)} too many attempts` : null,
    funnel.refused.other ? `${format(funnel.refused.other)} other` : null,
  ].filter(Boolean);
  const stats = [
    { label: "Completed after starting", value: funnel.completionRate == null ? "—" : `${funnel.completionRate}%`, detail: group ? "Booked out of started" : "Registered out of started" },
    { label: "Left without registering", value: format(funnel.abandoned), detail: "Started, then left the form" },
    { label: "Needed a fix", value: format(funnel.blocked), detail: "Pressed Register with an answer to fix" },
    { label: "Refused", value: format(funnel.refused.total), detail: refusedParts.length ? refusedParts.join(", ") : "Nothing refused" },
    { label: "Already registered", value: format(funnel.existing), detail: group ? "Sent with an email that already has a booking" : "Sent the form again" },
    { label: "Registered on a phone", value: funnel.mobileShare == null ? "—" : `${funnel.mobileShare}%`, detail: group ? "Of new bookings" : "Of new registrations" },
  ];
  const titleId = `${scope}-form-funnel-title`;
  return (
    <section aria-labelledby={titleId} className={card}>
      <div>
        <h2 id={titleId} className="text-h4 text-ink">
          Registration form
        </h2>
        <p className="text-caption text-ink-muted">
          {caption(scope)}, counted per browser tab (not per person) and without cookies. Answers are never recorded. People who turned on Do Not Track, and organisers who can{" "}
          {group ? "manage the group" : "edit the event"}, are not counted. {group ? "Each booking counts once, however many people or events it holds. " : null}UTC days, updated every minute.
        </p>
        {countingOff ? <p className="mt-1 text-caption font-semibold text-ink-secondary">Counting is turned off on this Yuyu site, so these are the numbers from before.</p> : null}
      </div>

      <ol className="flex flex-col gap-3">
        {funnel.steps.map((step) => (
          <li key={step.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 sm:grid-cols-[10rem_minmax(0,1fr)_9rem]">
            <span className="font-semibold text-ink">{step.label}</span>
            <span aria-hidden className="col-span-2 row-start-2 block h-2.5 w-full overflow-hidden rounded-full bg-track sm:col-span-1 sm:row-start-auto">
              <span className={cn("block h-full rounded-full", STEP_TONE[step.key])} style={{ width: `${step.value > 0 ? Math.max(2, Math.round((step.value / first) * 100)) : 0}%` }} />
            </span>
            <span className="text-right">
              <strong className="font-display text-xl font-extrabold text-ink">{format(step.value)}</strong>
              {step.percentOfPrevious != null ? (
                <span className="block text-caption text-ink-muted">{step.percentOfPrevious}% of the step before</span>
              ) : step.overflow ? (
                <span className="block text-caption text-ink-muted">More than the step before</span>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
      {funnel.steps.some((step) => step.overflow) ? (
        <p className="text-caption text-ink-muted">
          A step can be larger than the one before: a tab can send the form more than once, and someone can open the form in one tab and register in another, or on another day.
        </p>
      ) : null}

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {stats.map((stat) => (
          <div key={stat.label} className="flex flex-col-reverse gap-0.5">
            <dt className="text-caption text-ink-muted">
              <span className="block font-semibold text-ink-secondary">{stat.label}</span>
              {stat.detail}
            </dt>
            <dd className="font-display text-xl font-extrabold text-ink">{stat.value}</dd>
          </div>
        ))}
      </dl>

      {funnel.days.length > 0 ? (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-ink-secondary">
            Started and registered, {dayLabel(funnel.days[0]!.day)} to {dayLabel(funnel.days[funnel.days.length - 1]!.day)} (UTC)
          </h3>
          <div aria-hidden className="flex h-24 items-end gap-[3px]">
            {funnel.days.map((day) => (
              <span
                key={day.day}
                title={`${dayLabel(day.day)}: ${day.started} started, ${day.registered} registered, ${day.abandoned} left`}
                className="relative flex h-full min-w-0 flex-1 items-end"
              >
                <span className={cn("w-full rounded-sm", day.started > 0 ? "bg-accent-soft" : "bg-track")} style={{ height: day.started > 0 ? `max(4px, ${Math.round((day.started / largestDay) * 100)}%)` : 4 }} />
                {day.registered > 0 ? (
                  <span className="absolute bottom-0 left-0 w-full rounded-sm bg-success-solid" style={{ height: `max(3px, ${Math.round((Math.min(day.registered, largestDay) / largestDay) * 100)}%)` }} />
                ) : null}
              </span>
            ))}
          </div>
          <p aria-hidden className="mt-1 flex flex-wrap gap-x-4 text-[11px] text-ink-muted">
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-sm bg-accent-soft" /> Started
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-sm bg-success-solid" /> Registered
            </span>
          </p>
          <table className="sr-only">
            <caption>Registration form use per day</caption>
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col">Opened</th>
                <th scope="col">Started</th>
                <th scope="col">Registered</th>
                <th scope="col">Left without registering</th>
              </tr>
            </thead>
            <tbody>
              {funnel.days.map((day) => (
                <tr key={day.day}>
                  <th scope="row">{dayLabel(day.day)}</th>
                  <td>{day.opened}</td>
                  <td>{day.started}</td>
                  <td>{day.registered}</td>
                  <td>{day.abandoned}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

/** The event Analytics tab's card: all time, chart over the last 30 days. Nothing before anything was counted. */
export async function EventFormFunnelCard({ eventId, now }: { eventId: string; now: Date }) {
  const [funnel, countingOn] = await Promise.all([loadEventFormFunnel(eventId, now), isPageAnalyticsEnabled()]);
  return funnel ? <FormFunnelCard funnel={funnel} scope="event" countingOff={!countingOn} /> : null;
}

/** The event group dashboard page's card: all time, chart over the last 30 days. Nothing before anything was counted. */
export async function GroupFormFunnelCard({ groupId, now }: { groupId: string; now: Date }) {
  const [funnel, countingOn] = await Promise.all([loadGroupFormFunnel(groupId, now), isPageAnalyticsEnabled()]);
  return funnel ? <FormFunnelCard funnel={funnel} scope="group" countingOff={!countingOn} /> : null;
}
