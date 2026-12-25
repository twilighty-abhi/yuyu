import { ArrowRight } from "lucide-react";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadEmailReachSummary } from "@/lib/eventDashboard/emailReach";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { OpenTabButton } from "../EventDashboardTabs";
import { deliveryLine } from "../emails/reach";

/*
 * "Emails" on the Analytics tab (docs/FEATURES.md, "Emails"): how far the
 * event's broadcasts reached and what their tagged event links brought.
 * Counts only. Subjects are listed only for organisers who may open the
 * Emails tab, where they already see them.
 */

const card = "flex flex-col gap-4 rounded-xl border border-line bg-canvas p-5 sm:p-6";

function count(value: number) {
  return value.toLocaleString("en-GB");
}

export async function EmailReachCard({ ctx }: { ctx: EventDashboardContext }) {
  const [summary, countingOn] = await Promise.all([loadEmailReachSummary(ctx.event.id), isPageAnalyticsEnabled()]);
  if (!summary) return null;
  const { totals, latest } = summary;
  const untracked = totals.emails - totals.tracked;
  const stats = [
    { label: totals.emails === 1 ? "Email sent" : "Emails sent", value: count(totals.emails) },
    { label: totals.tracked > 0 ? `Delivered of ${count(totals.trackedRecipients)}` : "Delivered", value: totals.tracked > 0 ? count(totals.delivered) : "—" },
    { label: "Visits from emails", value: count(totals.visits) },
    { label: "Sign-ups from emails", value: count(totals.registrations) },
  ];
  const problems = [
    totals.bounced > 0 ? `${count(totals.bounced)} bounced (the address does not take mail)` : null,
    totals.failed > 0 ? `${count(totals.failed)} failed` : null,
    totals.skipped > 0 ? `${count(totals.skipped)} skipped (no longer in the audience)` : null,
  ].filter(Boolean);

  return (
    <section aria-labelledby="email-reach-title" className={card} data-testid="email-reach-card">
      <div>
        <h2 id="email-reach-title" className="text-h4 text-ink">
          Emails
        </h2>
        <p className="text-caption text-ink-muted">
          Emails sent from the Emails tab. Visits and sign-ups come from the event page and programme links in them, which carry <code>utm_source=yuyu</code>, and are counted with page visits. Opens and clicks are not tracked.
        </p>
        {!countingOn ? <p className="mt-1 text-caption font-semibold text-ink-secondary">Page visits are not counted on this Yuyu site, so visits from emails stay at the numbers from before.</p> : null}
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stats.map((stat) => (
          <div key={stat.label} className="flex flex-col-reverse gap-0.5">
            <dt className="text-caption text-ink-muted">{stat.label}</dt>
            <dd className="font-display text-xl font-extrabold tabular-nums text-ink">{stat.value}</dd>
          </div>
        ))}
      </dl>

      {problems.length > 0 || untracked > 0 ? (
        <p className="text-sm text-ink-secondary">
          {problems.join(" · ")}
          {problems.length > 0 && untracked > 0 ? ". " : ""}
          {untracked > 0 ? `${count(untracked)} older ${untracked === 1 ? "email was" : "emails were"} sent before delivery was counted.` : ""}
        </p>
      ) : null}

      {ctx.permissions.canSendEmails ? (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-ink-secondary">Latest</h3>
          <ul className="flex flex-col divide-y divide-line">
            {latest.map((row) => (
              <li key={row.id} className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0">
                <p className="font-semibold text-ink [overflow-wrap:anywhere]">{row.subject}</p>
                <p className="text-[13px] tabular-nums text-ink-muted">
                  {row.tracked ? deliveryLine(row) : `Sent to ${count(row.recipients)}, delivery not tracked`} · {count(row.visits)} {row.visits === 1 ? "visit" : "visits"} · {count(row.registrations)}{" "}
                  {row.registrations === 1 ? "sign-up" : "sign-ups"}
                </p>
              </li>
            ))}
          </ul>
          <OpenTabButton tab="emails" className="inline-flex min-h-8 items-center gap-1 self-start text-sm font-semibold text-ink underline-offset-4 hover:underline">
            Every email in the Emails tab <ArrowRight aria-hidden className="size-4" />
          </OpenTabButton>
        </div>
      ) : null}
    </section>
  );
}
