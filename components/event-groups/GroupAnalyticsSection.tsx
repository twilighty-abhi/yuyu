import Link from "next/link";
import { cn } from "@/lib/cn";
import { formatDayShort } from "@/lib/format/datetime";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { loadGroupAnalytics } from "@/lib/eventGroupAnalytics";
import {
  activityUptake,
  bookingSizes,
  bookingTimeline,
  checkInDays,
  entrySplit,
  eventFill,
  groupFunnel,
  isCountedStatus,
  peopleMix,
  percentOf,
  placesPerPass,
  preBooked,
  type Bucket,
} from "@/lib/eventGroupAnalyticsMetrics";

/*
 * "How the group is going" on the event group's dashboard page
 * (docs/EVENT_GROUPS.md, "Group analytics"). A server component: the page has
 * already checked that the viewer is an owner or admin of the organisation.
 * Counts in, markup out; no names, emails or pass links.
 */

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";

const STATUS_LABELS: Record<string, string> = { DRAFT: "Draft", PUBLISHED: "Published", HIDDEN: "Hidden", CANCELLED: "Cancelled" };

/** A local `YYYY-MM-DD` as "Wed 14 Oct" (noon UTC, so the date never shifts). */
function dayLabel(day: string) {
  return formatDayShort(`${day}T12:00:00.000Z`, "UTC");
}

function Bar({ share, tone, className }: { share: number; tone: string; className?: string }) {
  const width = share > 0 ? Math.max(2, Math.round(share * 100)) : 0;
  return (
    <span aria-hidden className={cn("block h-2.5 w-full overflow-hidden rounded-full bg-track", className)}>
      <span className={cn("block h-full rounded-full", tone)} style={{ width: `${width}%` }} />
    </span>
  );
}

function CardHeading({ id, title, children }: { id: string; title: string; children?: React.ReactNode }) {
  return (
    <div>
      <h3 id={id} className="text-h4 text-ink">
        {title}
      </h3>
      {children ? <p className="text-caption text-ink-muted">{children}</p> : null}
    </div>
  );
}

function BucketList({ buckets, tone }: { buckets: Bucket[]; tone: string }) {
  const known = buckets.reduce((sum, bucket) => sum + (bucket.count ?? 0), 0);
  return (
    <ul className="flex flex-col gap-3">
      {buckets.map((bucket) => (
        <li key={bucket.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
          <span className="text-sm font-semibold text-ink">{bucket.label}</span>
          <span className="text-right text-sm">{bucket.count == null ? <span className="text-ink-muted">fewer than 5</span> : <strong className="text-ink">{bucket.count}</strong>}</span>
          <Bar share={bucket.count && known > 0 ? bucket.count / known : 0} tone={tone} className="col-span-2 h-2" />
        </li>
      ))}
    </ul>
  );
}

const shown = (value: number | null) => (value == null ? "fewer than 5" : String(value));
const percent = (value: number | null) => (value == null ? "—" : `${value}%`);

export async function GroupAnalyticsSection({ organisationId, organisationSlug, groupId }: { organisationId: string; organisationSlug: string; groupId: string }) {
  const data = await loadGroupAnalytics(organisationId, groupId);
  if (!data) return null;

  const counted = data.events.filter((event) => isCountedStatus(event.status));
  const hasMainEntry = counted.some((event) => event.role === "MAIN_ENTRY");
  const hasActivity = counted.some((event) => event.role === "ACTIVITY");
  const sizes = bookingSizes(data.bookingSizes);
  const people = peopleMix(data.passes);
  const funnel = groupFunnel(data.funnel, hasMainEntry, hasActivity);
  const split = entrySplit(data.events);
  const timeline = bookingTimeline(data.bookingDays);
  const days = checkInDays(data.checkInDays);
  const average = placesPerPass(data.funnel);
  const leftOut = data.events.length - counted.length;

  return (
    <section aria-labelledby="group-analytics-title" className="flex flex-col gap-4" data-testid="group-analytics">
      <div>
        <h2 id="group-analytics-title" className="text-h3 text-ink">
          How the group is going
        </h2>
        <p className="mt-0.5 text-body-ui text-ink-muted">
          Current numbers across the group&apos;s events. A cancelled place is removed, so cancellations aren&apos;t counted. Crew are left out
          {leftOut > 0 ? ", and draft and cancelled events are listed but left out of the totals" : ""}. Counts of fewer than 5 people show as &ldquo;fewer than 5&rdquo;.
        </p>
      </div>

      {data.funnel.passes === 0 ? (
        <p className="rounded-lg border border-line bg-subtle p-4 text-body-ui text-ink-secondary">No one has registered through this group yet. Numbers appear here after the first booking.</p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[
              { label: "Bookings", value: String(sizes.bookings), detail: sizes.average != null ? `${sizes.average} people per booking on average` : "" },
              { label: "Passes", value: String(data.funnel.passes), detail: "One per person" },
              { label: "Places taken", value: String(data.funnel.places), detail: average != null ? `${average} events per pass on average` : "" },
              { label: "Walk-ins", value: String(split.walkIns), detail: split.walkInShare != null ? `${split.walkInShare}% of places at the door` : "Added at the door by a pass scan" },
            ].map((item) => (
              <div key={item.label} className="flex flex-col gap-1.5 rounded-xl border border-line bg-canvas p-4">
                <dt className="text-sm font-semibold text-ink-secondary">{item.label}</dt>
                <dd className="font-display text-3xl font-extrabold leading-none text-ink">{item.value}</dd>
                {item.detail ? <dd className="text-caption text-ink-muted">{item.detail}</dd> : null}
              </div>
            ))}
          </dl>

          <div className="grid gap-4 lg:grid-cols-2">
            <section aria-labelledby="group-analytics-funnel-title" className={card}>
              <CardHeading id="group-analytics-funnel-title" title="From pass to activity">
                Each bar is measured against every pass.
                {data.funnel.withoutPlaces > 0 ? ` ${data.funnel.withoutPlaces} ${data.funnel.withoutPlaces === 1 ? "pass holds" : "passes hold"} no place right now (every place cancelled, or walk-in only so far).` : ""}
              </CardHeading>
              <ol className="flex flex-col gap-4">
                {funnel.map((step, index) => (
                  <li key={step.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
                    <span className="flex flex-col">
                      <span className="font-semibold text-ink">{step.label}</span>
                      <span className="text-caption text-ink-muted">{step.hint}</span>
                    </span>
                    <span className="text-right">
                      <strong className="font-display text-xl font-extrabold text-ink">{step.value}</strong>
                      {step.percent != null ? <span className="block text-caption text-ink-muted">{step.percent}% of passes</span> : null}
                    </span>
                    <Bar share={step.share} tone={["bg-primary", "bg-accent", "bg-success-solid"][index] ?? "bg-primary"} className="col-span-2" />
                  </li>
                ))}
              </ol>
            </section>

            <section aria-labelledby="group-analytics-door-title" className={card}>
              <CardHeading id="group-analytics-door-title" title="Walk-ins and pre-booked">
                Confirmed places, crew left out. Walk-ins were added at the door by a pass scan; pre-booked places were registered online.
              </CardHeading>
              <span aria-hidden className="flex h-3.5 w-full gap-[3px] overflow-hidden rounded-full bg-track">
                {split.preBooked > 0 ? <span className="h-full rounded-l-full bg-accent last:rounded-r-full" style={{ flexGrow: split.preBooked, flexBasis: 0, minWidth: 6 }} /> : null}
                {split.walkIns > 0 ? <span className="h-full rounded-r-full bg-brand-marigold first:rounded-l-full" style={{ flexGrow: split.walkIns, flexBasis: 0, minWidth: 6 }} /> : null}
              </span>
              <dl className="grid grid-cols-3 gap-3">
                <div className="flex flex-col-reverse gap-0.5">
                  <dt className="text-caption text-ink-muted">Pre-booked</dt>
                  <dd className="font-display text-xl font-extrabold text-ink">{split.preBooked}</dd>
                </div>
                <div className="flex flex-col-reverse gap-0.5">
                  <dt className="text-caption text-ink-muted">Pre-booked and checked in</dt>
                  <dd className="font-display text-xl font-extrabold text-ink">
                    {split.preBookedCheckedIn}
                    {split.preBooked > 0 ? <span className="ml-1.5 text-sm font-semibold text-ink-muted">{percentOf(split.preBookedCheckedIn, split.preBooked)}%</span> : null}
                  </dd>
                </div>
                <div className="flex flex-col-reverse gap-0.5">
                  <dt className="text-caption text-ink-muted">Walk-ins</dt>
                  <dd className="font-display text-xl font-extrabold text-ink">{split.walkIns}</dd>
                </div>
              </dl>
            </section>
          </div>

          {timeline ? (
            <section aria-labelledby="group-analytics-time-title" className={card}>
              <CardHeading id="group-analytics-time-title" title="Bookings over time">
                Passes per {timeline.intervalDays === 1 ? "day" : `${timeline.intervalDays} days`} by when they were booked, in the group&apos;s timezone. {timeline.bookings} {timeline.bookings === 1 ? "booking" : "bookings"}, {timeline.passes}{" "}
                {timeline.passes === 1 ? "pass" : "passes"}.
              </CardHeading>
              <div aria-hidden className="flex h-40 items-end gap-1 sm:gap-1.5">
                {timeline.columns.map((column) => (
                  <span key={column.start} title={`${dayLabel(column.start)}: ${column.bookings} bookings, ${column.passes} passes`} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
                    {column.passes > 0 ? <span className="text-[11px] font-semibold tabular-nums text-ink-secondary">{column.passes}</span> : null}
                    <span className={cn("w-full max-w-8 rounded-full", column.passes > 0 ? "bg-primary" : "bg-track")} style={{ height: column.passes > 0 ? `max(6px, ${Math.round((column.passes / timeline.largest) * 75)}%)` : 6 }} />
                  </span>
                ))}
              </div>
              <div aria-hidden className="grid grid-cols-2 gap-2 text-[11px] text-ink-muted">
                <span>{dayLabel(timeline.columns[0]!.start)}</span>
                <span className="text-right">{timeline.columns.length > 1 ? dayLabel(timeline.columns[timeline.columns.length - 1]!.start) : ""}</span>
              </div>
              <table className="sr-only">
                <caption>Bookings and passes per {timeline.intervalDays === 1 ? "day" : `${timeline.intervalDays} days`}, oldest first</caption>
                <thead>
                  <tr>
                    <th scope="col">From</th>
                    <th scope="col">Bookings</th>
                    <th scope="col">Passes</th>
                  </tr>
                </thead>
                <tbody>
                  {timeline.columns.map((column) => (
                    <tr key={column.start}>
                      <th scope="row">{dayLabel(column.start)}</th>
                      <td>{column.bookings}</td>
                      <td>{column.passes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ) : null}

          <div className="grid gap-4 lg:grid-cols-2">
            <section aria-labelledby="group-analytics-sizes-title" className={card}>
              <CardHeading id="group-analytics-sizes-title" title="People per booking">
                How many passes each booking holds: the contact and any children they registered.
              </CardHeading>
              <BucketList buckets={sizes.buckets} tone="bg-primary" />
            </section>

            <section aria-labelledby="group-analytics-people-title" className={card}>
              <CardHeading id="group-analytics-people-title" title="Children and minors">
                {data.personalDataRemovedAt ? "Personal details were removed after the group ended, so minor flags and ages may no longer be counted." : "Ages are asked for children only, when the group collects minor details."}
              </CardHeading>
              <dl className="grid grid-cols-2 gap-3">
                <div className="flex flex-col-reverse gap-0.5">
                  <dt className="text-caption text-ink-muted">Children registered by a parent</dt>
                  <dd className="font-display text-xl font-extrabold text-ink">{shown(people.children)}</dd>
                </div>
                <div className="flex flex-col-reverse gap-0.5">
                  <dt className="text-caption text-ink-muted">Minors</dt>
                  <dd className="font-display text-xl font-extrabold text-ink">{shown(people.minors)}</dd>
                </div>
              </dl>
              {people.hasAges ? <BucketList buckets={people.ageBuckets} tone="bg-brand-marigold" /> : <p className="text-caption text-ink-muted">No ages recorded.</p>}
            </section>
          </div>
        </>
      )}

      {data.events.length > 0 ? (
        <section aria-labelledby="group-analytics-events-title" className="flex flex-col gap-3">
          <CardHeading id="group-analytics-events-title" title="Each event">
            Places taken against capacity, waitlist, walk-ins and check-ins. Uptake is the share of passes with a main-entry place that also hold a place at the activity.
          </CardHeading>
          <Table label="Each event in the group">
            <THead>
              <tr>
                <TH>Event</TH>
                <TH className="text-right">Places taken</TH>
                <TH className="text-right">Waitlist</TH>
                <TH className="text-right">Pre-booked</TH>
                <TH className="text-right">Walk-ins</TH>
                <TH className="text-right">Checked in</TH>
                <TH className="text-right">Uptake</TH>
              </tr>
            </THead>
            <TBody>
              {data.events.map((event) => {
                const fill = eventFill(event);
                const isCounted = isCountedStatus(event.status);
                return (
                  <TR key={event.id} className={cn(!isCounted && "text-ink-muted")}>
                    <TD className="min-w-48">
                      <Link href={`/dashboard/${organisationSlug}/event/${event.id}?tab=analytics`} className="font-semibold text-ink underline-offset-4 hover:underline">
                        {event.title}
                      </Link>
                      <span className="ml-2 text-caption text-ink-muted">
                        {event.role === "MAIN_ENTRY" ? "Main entry" : "Activity"}
                        {isCounted ? "" : ` · ${STATUS_LABELS[event.status] ?? event.status}, not in totals`}
                      </span>
                    </TD>
                    <TD className="text-right tabular-nums">
                      {event.confirmed}
                      {event.capacity != null ? ` / ${event.capacity}` : ""}
                      {fill != null ? <span className="block text-caption text-ink-muted">{fill}% full</span> : null}
                    </TD>
                    <TD className="text-right tabular-nums">{event.waitlisted}</TD>
                    <TD className="text-right tabular-nums">{preBooked(event)}</TD>
                    <TD className="text-right tabular-nums">{event.walkIns}</TD>
                    <TD className="text-right tabular-nums">{event.checkedIn}</TD>
                    <TD className="text-right tabular-nums">{isCounted ? percent(activityUptake(event, data.funnel.mainEntryPlace)) : "—"}</TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </section>
      ) : null}

      {days.length > 0 ? (
        <section aria-labelledby="group-analytics-days-title" className="flex flex-col gap-3">
          <CardHeading id="group-analytics-days-title" title="Check-ins per day">
            In the group&apos;s timezone. A person checked in at several events counts once per event; a per-day event counts each day.
          </CardHeading>
          <Table label="Check-ins per day">
            <THead>
              <tr>
                <TH>Day</TH>
                <TH className="text-right">Main entry</TH>
                <TH className="text-right">Activities</TH>
                <TH className="text-right">Total</TH>
              </tr>
            </THead>
            <TBody>
              {days.map((day) => (
                <TR key={day.day}>
                  <TD className="whitespace-nowrap">{dayLabel(day.day)}</TD>
                  <TD className="text-right tabular-nums">{day.mainEntry}</TD>
                  <TD className="text-right tabular-nums">{day.activities}</TD>
                  <TD className="text-right font-semibold tabular-nums">{day.total}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </section>
      ) : null}
    </section>
  );
}
