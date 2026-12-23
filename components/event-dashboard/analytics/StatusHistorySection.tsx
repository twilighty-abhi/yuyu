import { cn } from "@/lib/cn";
import { formatDate } from "@/lib/format/datetime";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadStatusHistory } from "@/lib/eventDashboard/statusHistory";
import { CANCEL_GROUPS, foldCancellations, formatWait, historyTimeline, localDayKey, share, type StatusHistorySummary } from "./statusHistory";

/*
 * "Sign-ups, cancellations and the waitlist": the event's registration status
 * history (lib/rsvpStatusHistory.ts) as counts. Self-contained: it loads its
 * own data and renders nothing until a change has been recorded for the event.
 */

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function Stat({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    // The value shows first so values line up across a row whatever the label's length.
    <div className="flex flex-col gap-0.5">
      <dt className="text-caption text-ink-muted">
        {label}
        {detail ? <span className="block">{detail}</span> : null}
      </dt>
      <dd className="order-first font-display text-xl font-extrabold text-ink">{value}</dd>
    </div>
  );
}

function Block({ id, title, caption, children }: { id: string; title: string; caption?: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3 rounded-lg border border-line p-4">
      <div>
        <h3 id={id} className="text-sm font-semibold text-ink">
          {title}
        </h3>
        {caption ? <p className="text-caption text-ink-muted">{caption}</p> : null}
      </div>
      {children}
    </section>
  );
}

export async function StatusHistorySection({ ctx }: { ctx: EventDashboardContext }) {
  const { event, now, permissions } = ctx;
  if (!permissions.canViewAnalytics) return null;
  const summary = await loadStatusHistory(event, now);
  if (!summary) return null;
  return <StatusHistoryView summary={summary} timeZone={event.timezone} until={event.endDateTime < now ? event.endDateTime : now} />;
}

export function StatusHistoryView({ summary, timeZone, until }: { summary: StatusHistorySummary; timeZone: string; until: Date }) {
  const timeline = historyTimeline(summary.days, localDayKey(until, timeZone));
  const cancellations = foldCancellations(summary.cancellations);
  const signUps = summary.days.reduce((sum, day) => sum + day.signUps, 0);
  const byGuests = cancellations.byGroup.guest + cancellations.byGroup.attendance;
  // Cancellations of registrations made before recording began can outnumber recorded sign-ups: no rate then.
  const guestRate = byGuests <= signUps ? share(byGuests, signUps) : null;
  const { waitlist, approvals, noShows } = summary;
  const showWaitlist = waitlist.joined > 0 || waitlist.promoted > 0 || waitlist.waitingNow > 0;
  const showApprovals = approvals.requests > 0 || approvals.pendingNow > 0;
  const unit = timeline && timeline.intervalDays > 1 ? `${timeline.intervalDays} days` : "day";
  const middle = timeline ? Math.floor((timeline.columns.length - 1) / 2) : 0;

  return (
    <section aria-labelledby="analytics-history-title" className="flex flex-col gap-5 rounded-xl border border-line bg-canvas p-5 sm:p-6" data-testid="analytics-status-history">
      <div>
        <h2 id="analytics-history-title" className="text-h4 text-ink">
          Sign-ups, cancellations and the waitlist
        </h2>
        <p className="text-caption text-ink-muted">
          Every registration change since {formatDate(summary.trackedSince, timeZone)}, including people who later cancelled. Crew and walk-ins are left out.
        </p>
        {summary.untracked > 0 ? (
          <p className="text-caption text-ink-muted">
            {plural(summary.untracked, "current registration was", "current registrations were")} made before changes were recorded, so {summary.untracked === 1 ? "it isn't" : "they aren't"} in the sign-up counts.
          </p>
        ) : null}
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Sign-ups recorded" value={String(signUps)} />
        <Stat label="Cancelled or removed" value={String(cancellations.total)} />
        <Stat label="Registered now" value={String(summary.current)} />
        <Stat label="Cancelled by guests" value={guestRate != null ? `${guestRate}%` : "—"} detail={guestRate != null ? `${byGuests} of ${signUps} sign-ups` : undefined} />
      </dl>

      {timeline ? (
        <div className="flex flex-col gap-2">
          <p className="text-caption text-ink-muted">
            Per {unit}, in the event&apos;s timezone: sign-ups above the line, cancellations and removals below.
          </p>
          <div aria-hidden className="flex h-44 gap-1 sm:gap-1.5">
            {timeline.columns.map((column, index) => (
              <span key={index} title={`${column.label}: ${plural(column.signUps, "sign-up")}, ${plural(column.removed, "cancellation")}`} className="flex h-full min-w-0 flex-1 flex-col items-center">
                <span className="flex h-1/2 w-full flex-col items-center justify-end gap-0.5 border-b border-line pb-px">
                  {column.signUps > 0 ? <span className="text-[11px] font-semibold tabular-nums text-ink-secondary">{column.signUps}</span> : null}
                  {column.signUps > 0 ? <span className="w-full max-w-8 rounded-t-full bg-brand-marigold" style={{ height: `max(4px, ${Math.round((column.signUps / timeline.largest) * 70)}%)` }} /> : null}
                </span>
                <span className="flex h-1/2 w-full flex-col items-center justify-start gap-0.5 pt-px">
                  {column.removed > 0 ? <span className="w-full max-w-8 rounded-b-full bg-danger-solid" style={{ height: `max(4px, ${Math.round((column.removed / timeline.largest) * 70)}%)` }} /> : null}
                  {column.removed > 0 ? <span className="text-[11px] font-semibold tabular-nums text-ink-secondary">{column.removed}</span> : null}
                </span>
              </span>
            ))}
          </div>
          <div aria-hidden className="grid grid-cols-3 gap-2 text-[11px] text-ink-muted">
            <span>{timeline.columns[0]!.label}</span>
            <span className="text-center">{timeline.columns.length > 2 ? timeline.columns[middle]!.label : ""}</span>
            <span className="text-right">{timeline.columns.length > 1 ? timeline.columns[timeline.columns.length - 1]!.label : ""}</span>
          </div>
          <ul aria-hidden className="flex flex-wrap gap-4 text-caption text-ink-muted">
            <li className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-full bg-brand-marigold" /> Sign-ups
            </li>
            <li className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-full bg-danger-solid" /> Cancelled or removed
            </li>
          </ul>
          <table className="sr-only">
            <caption>Sign-ups and cancellations per {unit}, oldest first</caption>
            <thead>
              <tr>
                <th scope="col">Period</th>
                <th scope="col">Sign-ups</th>
                <th scope="col">Cancelled or removed</th>
              </tr>
            </thead>
            <tbody>
              {timeline.columns.map((column, index) => (
                <tr key={index}>
                  <th scope="row">{column.label}</th>
                  <td>{column.signUps}</td>
                  <td>{column.removed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        {cancellations.total > 0 ? (
          <Block id="analytics-history-cancellations" title="Cancellations" caption="Why registrations ended, and how long before the start.">
            <ul className="flex flex-col divide-y divide-line">
              {CANCEL_GROUPS.filter((group) => cancellations.byGroup[group.key] > 0).map((group) => (
                <li key={group.key} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 py-2 first:pt-0 last:pb-0">
                  <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full", group.tone)} />
                  <span className="flex flex-col">
                    <span className="text-sm font-semibold text-ink">{group.label}</span>
                    <span className="text-caption text-ink-muted">{group.hint}</span>
                  </span>
                  <strong className="text-right text-ink">{cancellations.byGroup[group.key]}</strong>
                </li>
              ))}
            </ul>
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Cancellations by how long before the start, and why</caption>
              <thead>
                <tr className="text-caption text-ink-muted">
                  <th scope="col" className="py-1 font-normal">
                    When
                  </th>
                  {cancellations.groups.length > 1
                    ? cancellations.groups.map((key) => (
                        <th key={key} scope="col" className="py-1 text-right font-normal">
                          {CANCEL_GROUPS.find((group) => group.key === key)!.short}
                        </th>
                      ))
                    : null}
                  <th scope="col" className="py-1 text-right font-normal">
                    Total
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {cancellations.buckets.map((bucket) => (
                  <tr key={bucket.key}>
                    <th scope="row" className="py-1.5 font-semibold text-ink">
                      {bucket.label}
                    </th>
                    {cancellations.groups.length > 1
                      ? cancellations.groups.map((key) => (
                          <td key={key} className="py-1.5 text-right tabular-nums text-ink-secondary">
                            {bucket.byGroup[key]}
                          </td>
                        ))
                      : null}
                    <td className="py-1.5 text-right font-semibold tabular-nums text-ink">{bucket.total}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Block>
        ) : null}

        {showWaitlist ? (
          <Block id="analytics-history-waitlist" title="Waitlist" caption="People who joined the waitlist, and who got a place from it.">
            <dl className="grid grid-cols-2 gap-3">
              <Stat label="Joined the waitlist" value={String(waitlist.joined)} />
              <Stat label="Got a place" value={String(waitlist.promoted)} detail={waitlist.promoted > 0 ? `${waitlist.autoPromoted} automatically, ${waitlist.promoted - waitlist.autoPromoted} by an organiser` : undefined} />
              <Stat label="Median time on the waitlist" value={formatWait(waitlist.medianWaitSeconds) ?? "—"} detail={waitlist.medianWaitSeconds == null ? "Shows once someone gets a place" : "Until they got a place"} />
              <Stat label="Left without a place" value={String(waitlist.left)} detail={`${waitlist.waitingNow} still waiting`} />
            </dl>
          </Block>
        ) : null}

        {showApprovals ? (
          <Block id="analytics-history-approvals" title="Approvals" caption="Requests on an approval-required event, and how quickly they were decided.">
            <dl className="grid grid-cols-2 gap-3">
              <Stat label="Requests" value={String(approvals.requests)} detail={`${approvals.approved} approved, ${approvals.declined} declined${approvals.withdrawn > 0 ? `, ${approvals.withdrawn} withdrawn` : ""}`} />
              <Stat label="Median time to decide" value={formatWait(approvals.medianDecisionSeconds) ?? "—"} detail={approvals.medianDecisionSeconds == null ? "Shows after the first decision" : "From request to approval or decline"} />
              <Stat label="Waiting for a decision" value={String(approvals.pendingNow)} detail={approvals.pendingNow > 0 && approvals.medianPendingSeconds != null ? `Median wait so far ${formatWait(approvals.medianPendingSeconds)}` : undefined} />
              {approvals.pendingNow > 0 ? <Stat label="Longest waiting" value={formatWait(approvals.oldestPendingSeconds) ?? "—"} /> : null}
            </dl>
          </Block>
        ) : null}

        {noShows && noShows.confirmed > 0 ? (
          <Block id="analytics-history-no-shows" title="No-shows" caption="Guests with a place who were never checked in, by how they got their place.">
            <dl className="grid grid-cols-2 gap-3">
              <Stat label="Didn't come" value={String(noShows.noShows)} detail={`of ${noShows.confirmed} with a place (${share(noShows.noShows, noShows.confirmed) ?? 0}%)`} />
              {noShows.fromWaitlist.confirmed > 0 ? (
                <Stat label="From the waitlist" value={String(noShows.fromWaitlist.noShows)} detail={`of ${noShows.fromWaitlist.confirmed} didn't come (${share(noShows.fromWaitlist.noShows, noShows.fromWaitlist.confirmed) ?? 0}%)`} />
              ) : null}
              {noShows.approved.confirmed > 0 ? (
                <Stat label="Approved requests" value={String(noShows.approved.noShows)} detail={`of ${noShows.approved.confirmed} didn't come (${share(noShows.approved.noShows, noShows.approved.confirmed) ?? 0}%)`} />
              ) : null}
            </dl>
          </Block>
        ) : null}
      </div>
    </section>
  );
}
