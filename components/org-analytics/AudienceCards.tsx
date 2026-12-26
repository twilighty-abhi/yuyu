import type { ReactNode } from "react";
import { percentOf, suppressSplit, type MaskedCount } from "@/lib/orgAnalyticsMetrics";
import type { ApprovalOutcomes, StatusMix, WaitlistDemand } from "@/lib/orgAnalytics/compare";
import type { AttendanceAnswers, AudienceMix, NewVsReturning } from "@/lib/orgAnalytics";
import { card, CardTitle, fmt } from "@/components/org-analytics/OrgAnalyticsSections";

/*
 * Audience tab cards. Counts in, markup out. Any split of people hides
 * groups of fewer than 5, plus one more part when the total would give a
 * hidden one away (suppressSplit); shares of hidden parts are hidden too.
 */

type Item = { label: string; count: MaskedCount };

function maskedText(count: MaskedCount) {
  if (count.value != null) return <strong className="text-ink">{fmt(count.value)}</strong>;
  return <span className="text-ink-muted">{count.masked === "complement" ? "hidden" : "fewer than 5"}</span>;
}

/** Horizontal bars with counts and shares. `masked` items show their reason, not a number. */
export function BarList({ items, label }: { items: Item[]; label: string }) {
  const known = items.reduce((sum, item) => sum + (item.count.value ?? 0), 0);
  const anyHidden = items.some((item) => item.count.masked);
  return (
    <>
      <ul className="flex flex-col gap-3" aria-label={label}>
        {items.map((item) => {
          const share = item.count.value != null && !anyHidden ? percentOf(item.count.value, known) : null;
          return (
            <li key={item.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5">
              <span className="text-sm font-semibold text-ink">{item.label}</span>
              <span className="text-right text-sm">
                {maskedText(item.count)}
                {share != null ? <span className="ml-1.5 text-ink-muted">{share}%</span> : null}
              </span>
              <span aria-hidden className="col-span-2 block h-2 w-full overflow-hidden rounded-full bg-track">
                <span className="block h-full rounded-full bg-primary" style={{ width: `${item.count.value ? Math.max(2, percentOf(item.count.value, known) ?? 0) : 0}%` }} />
              </span>
            </li>
          );
        })}
      </ul>
      {anyHidden ? <p className="text-caption text-ink-muted">Groups of fewer than 5 people are hidden, and so is one more number when the others would give a hidden one away.</p> : null}
    </>
  );
}

const plain = (value: number): MaskedCount => ({ value, masked: null });

function Section({ id, title, caption, children }: { id: string; title: string; caption?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className={card}>
      <CardTitle id={id} title={title}>
        {caption}
      </CardTitle>
      {children}
    </section>
  );
}

/** Registrations by status. Acts, not people, at events the owners already see: not hidden. */
export function StatusMixCard({ status }: { status: StatusMix }) {
  return (
    <Section id="org-analytics-status-title" title="Registrations by status" caption="Every registration counted, by where it stands now. People going, checked in and turnout count confirmed places only.">
      <BarList
        label="Registrations by status"
        items={[
          { label: "Confirmed", count: plain(status.confirmed) },
          { label: "On the waitlist", count: plain(status.waitlisted) },
          { label: "Waiting for approval", count: plain(status.pending) },
          { label: "Declined", count: plain(status.rejected) },
        ]}
      />
    </Section>
  );
}

export function AudienceMixCard({ mix, crewIncluded }: { mix: AudienceMix; crewIncluded: boolean }) {
  // Sponsor staff passes (docs/SPONSOR_PORTAL.md) and speaker tickets
  // (docs/SPEAKER_PORTAL.md) are opt-in, so their bars show only when there are some.
  const staff = mix.sponsorStaff > 0;
  const speakers = mix.speakers > 0;
  const labels = ["Signed-in accounts", "Guests without an account", "Group passes", "Children", "Walk-ins at the door", ...(staff ? ["Sponsor staff passes"] : []), ...(speakers ? ["Speaker tickets"] : []), ...(crewIncluded ? ["Crew"] : [])];
  const values = [mix.accounts, mix.guests, mix.passes, mix.children, mix.walkins, ...(staff ? [mix.sponsorStaff] : []), ...(speakers ? [mix.speakers] : []), ...(crewIncluded ? [mix.crew] : [])];
  const masked = suppressSplit(values);
  return (
    <Section id="org-analytics-mix-title" title="Who took a place" caption="Confirmed places by kind of registration. A group pass is one place per pass; walk-ins are counted once, as walk-ins.">
      <BarList label="Confirmed places by kind" items={labels.map((label, index) => ({ label, count: masked[index]! }))} />
    </Section>
  );
}

export function NewReturningCard({ cohorts }: { cohorts: NewVsReturning }) {
  if (cohorts == null) {
    return (
      <Section id="org-analytics-cohort-title" title="New and returning people">
        <p className="text-sm text-ink-muted">Choose a period with a start date to tell new people from returning ones: All time has nothing before it.</p>
      </Section>
    );
  }
  if (cohorts.tooMany) {
    return (
      <Section id="org-analytics-cohort-title" title="New and returning people">
        <p className="text-sm text-ink-muted">Too many people to split for this period. Choose a shorter one.</p>
      </Section>
    );
  }
  const [fresh, back] = suppressSplit([cohorts.newPeople, cohorts.returning]);
  return (
    <Section
      id="org-analytics-cohort-title"
      title="New and returning people"
      caption="Returning people had a confirmed place at one of your earlier events (crew left out). Accounts and guest emails only: passes and children can't be told apart across events."
    >
      <BarList
        label="New and returning people"
        items={[
          { label: "New to your events", count: fresh! },
          { label: "Came before", count: back! },
        ]}
      />
    </Section>
  );
}

export function AttendanceAnswersCard({ answers }: { answers: AttendanceAnswers }) {
  if (!answers) return null;
  const masked = suppressSplit([answers.attending, answers.notAttending, answers.noReply]);
  return (
    <Section id="org-analytics-answers-title" title="Attendance confirmation" caption={`Answers to the "Are you still coming?" emails you sent: ${fmt(answers.asked)} asked.`}>
      <BarList
        label="Attendance confirmation answers"
        items={[
          { label: "Still coming", count: masked[0]! },
          { label: "Not coming", count: masked[1]! },
          { label: "No reply yet", count: masked[2]! },
        ]}
      />
    </Section>
  );
}

export function ApprovalCard({ approval }: { approval: ApprovalOutcomes }) {
  if (!approval) return null;
  return (
    <Section id="org-analytics-approval-title" title="Approval decisions" caption={`Registrations at ${fmt(approval.events)} approval-needed ${approval.events === 1 ? "event" : "events"}.`}>
      <BarList
        label="Approval decisions"
        items={[
          { label: "Approved", count: plain(approval.approved) },
          { label: "Declined", count: plain(approval.declined) },
          { label: "Still waiting", count: plain(approval.waiting) },
        ]}
      />
    </Section>
  );
}

export function WaitlistCard({ waitlist }: { waitlist: WaitlistDemand }) {
  return (
    <Section id="org-analytics-waitlist-title" title="Waitlists" caption="How many people are waiting for a place. How many moved from a waitlist to a place isn't recorded yet.">
      <dl className="grid grid-cols-2 gap-3">
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Events with a waitlist</dt>
          <dd className="font-display text-xl font-extrabold text-ink">{fmt(waitlist.eventsWithWaitlist)}</dd>
        </div>
        <div className="flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">People on a waitlist</dt>
          <dd className="font-display text-xl font-extrabold text-ink">{fmt(waitlist.waitlistedNow)}</dd>
        </div>
        <div className="col-span-2 flex flex-col-reverse gap-0.5">
          <dt className="text-caption text-ink-muted">Still waiting when their event ended (at {fmt(waitlist.finishedWithWaitlist)} finished {waitlist.finishedWithWaitlist === 1 ? "event" : "events"})</dt>
          <dd className="font-display text-xl font-extrabold text-ink">{fmt(waitlist.leftOnWaitlistAtFinished)}</dd>
        </div>
      </dl>
    </Section>
  );
}
