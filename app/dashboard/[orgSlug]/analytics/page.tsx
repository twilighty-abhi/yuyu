import type { Metadata } from "next";
import { BarChart3, Download } from "lucide-react";
import { prisma } from "@/lib/db";
import { requireOrgRole } from "@/lib/permissions";
import { loadOrgAnalyticsRows, loadRepeatAttendance } from "@/lib/orgAnalytics";
import {
  ORG_ANALYTICS_RANGES,
  RANGE_LABELS,
  orgAnalyticsWindow,
  orgTotals,
  parseOrgAnalyticsRange,
  parseOrgAnalyticsSort,
  periodColumns,
  sortOrgRows,
  type OrgAnalyticsRange,
  type OrgAnalyticsSort,
} from "@/lib/orgAnalyticsMetrics";
import { OrgPageHeader } from "@/components/dashboard/org/OrgPageHeader";
import { EventsTable, PeriodChart, RepeatCard } from "@/components/org-analytics/OrgAnalyticsSections";
import { HelpLink } from "@/components/help/HelpLink";
import { PageVisitsCard } from "@/components/analytics/PageVisitsCard";
import { groupIdsOfEvents, loadOrgPageVisits } from "@/lib/pageAnalytics/read";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { buttonClasses } from "@/components/ui/button";
import { EmptyState, StatTile } from "@/components/ui/display";
import { NavTabs } from "@/components/ui/tabs";

export const metadata: Metadata = { title: "Analytics", robots: { index: false, follow: false } };

type Props = { params: Promise<{ orgSlug: string }>; searchParams: Promise<{ range?: string | string[]; sort?: string | string[] }> };

/** Rows shown in the events table; the CSV holds every row in the window. */
const TABLE_ROWS = 100;

/**
 * Organisation analytics: counts across every event and series date that
 * started in the chosen window. Owners and admins only, checked here as well
 * as in the segment layout; every query is scoped by the organisation id.
 */
export default async function OrgAnalyticsPage({ params, searchParams }: Props) {
  const { orgSlug } = await params;
  const query = await searchParams;
  const { organisation } = await requireOrgRole(orgSlug, "ADMIN");
  const range = parseOrgAnalyticsRange(query.range);
  const sort = parseOrgAnalyticsSort(query.sort);
  const now = new Date();
  const window = orgAnalyticsWindow(range, now);

  const [profile, { rows, truncated }] = await Promise.all([
    prisma.organisation.findUniqueOrThrow({ where: { id: organisation.id }, select: { logoUrl: true } }),
    loadOrgAnalyticsRows(organisation.id, window),
  ]);
  // Page visits of the one-off events in the period (series dates have no
  // counted page), plus the group pages of the event groups those events
  // belong to (docs/EVENT_GROUPS.md, "Page visits").
  const visitEventIds = rows.filter((row) => row.kind === "event").map((row) => row.id);
  const visitGroupIds = await groupIdsOfEvents(organisation.id, visitEventIds);
  const [repeat, visits, countingOn] = await Promise.all([
    loadRepeatAttendance(rows),
    loadOrgPageVisits(visitEventIds, now, visitGroupIds),
    isPageAnalyticsEnabled(),
  ]);
  const totals = orgTotals(rows, now);
  const period = periodColumns(rows, window);
  const sorted = sortOrgRows(rows, sort, now);

  const base = `/dashboard/${organisation.slug}/analytics`;
  const href = (next: { range?: OrgAnalyticsRange; sort?: OrgAnalyticsSort }) => {
    const params = new URLSearchParams();
    const nextRange = next.range ?? range;
    const nextSort = next.sort ?? sort;
    if (nextRange !== "12m") params.set("range", nextRange);
    if (nextSort !== "date") params.set("sort", nextSort);
    const search = params.toString();
    return search ? `${base}?${search}` : base;
  };
  const csvHref = `/api/exports/orgs/${organisation.slug}/analytics?range=${range}`;
  const percent = (value: number | null) => (value == null ? "—" : `${value}%`);

  return (
    <div className="flex flex-col gap-6">
      <OrgPageHeader
        organisation={{ name: organisation.name, slug: organisation.slug, logoUrl: profile.logoUrl }}
        title="Analytics"
        description="How your events are doing together: guests, turnout, feedback and people who come back. Counts only, never names."
        actions={
          <>
            <HelpLink article="organisations/analytics" />
            {rows.length ? (
              <a href={csvHref} className={buttonClasses({ variant: "secondary", size: "sm" })} download>
                <Download aria-hidden className="size-4" /> Download CSV
              </a>
            ) : null}
          </>
        }
      />

      <NavTabs label="Time range" items={ORG_ANALYTICS_RANGES.map((value) => ({ href: href({ range: value }), label: RANGE_LABELS[value], active: value === range }))} />

      {rows.length === 0 ? (
        <EmptyState icon={<BarChart3 />} title="No events in this period">
          Events and series dates show up here once they have started. Drafts and cancelled events are left out.
        </EmptyState>
      ) : (
        <>
          {truncated ? <p className="text-caption text-ink-muted">This period has a very large number of events, so only the most recent ones are counted. Choose a shorter period to count them all.</p> : null}
          <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Key numbers">
            <li>
              <StatTile label="Events" value={totals.events.toLocaleString("en-GB")} hint={`${totals.responded.toLocaleString("en-GB")} registrations`} />
            </li>
            <li>
              <StatTile label="Going" value={totals.going.toLocaleString("en-GB")} hint={`${totals.checkedIn.toLocaleString("en-GB")} checked in`} />
            </li>
            <li>
              <StatTile
                label="Turnout"
                value={percent(totals.turnout)}
                hint={totals.turnout == null ? "Shows once an event has ended" : `${totals.noShows.toLocaleString("en-GB")} going but not checked in`}
                progress={totals.turnout == null ? undefined : { value: totals.turnout, max: 100, tone: "success" }}
              />
            </li>
            <li>
              <StatTile label="Feedback" value={totals.feedback.toLocaleString("en-GB")} hint={totals.feedbackRate == null ? "No feedback forms yet" : `${totals.feedbackRate}% of people checked in replied`} />
            </li>
          </ul>
          <div className="grid gap-5 lg:grid-cols-2">
            <PeriodChart unit={period.unit} columns={period.columns} />
            <RepeatCard repeat={repeat} />
          </div>
          {visits ? <PageVisitsCard visits={visits} scope="organisation" countingOff={!countingOn} withGroups={visitGroupIds.length > 0} /> : null}
          <EventsTable rows={sorted.slice(0, TABLE_ROWS)} total={rows.length} sort={sort} sortHref={(value) => href({ sort: value })} orgSlug={organisation.slug} now={now} />
        </>
      )}
    </div>
  );
}
