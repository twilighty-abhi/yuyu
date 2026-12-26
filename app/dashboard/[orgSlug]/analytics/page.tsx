import type { Metadata } from "next";
import Link from "next/link";
import { BarChart3 } from "lucide-react";
import { prisma } from "@/lib/db";
import { requireOrgPermission } from "@/lib/permissions";
import { checkRateLimitById } from "@/lib/rateLimit";
import { databaseKnowsTimeZone, loadOrgDefaultTimeZone, loadOrgGroupOptions, loadOrgTagOptions, OrgAnalyticsTimeoutError, resolveGroupFilter, withAnalyticsSnapshot } from "@/lib/orgAnalytics";
import { loadOrgAnalyticsView, type OrgAnalyticsViewData } from "@/lib/orgAnalytics/load";
import {
  activeFilterNames,
  clearedFilters,
  dayInZone,
  orgAnalyticsHref,
  parseOrgAnalyticsFilters,
  resolveWindow,
  seriesExcluded,
  VIEW_LABELS,
  VIEWS,
  type OrgAnalyticsFilters,
  type OrgAnalyticsNotice,
  type OrgAnalyticsWindow,
} from "@/lib/orgAnalytics/filters";
import { countDelta, rateDelta, sortOrgRows, SMALL_GROUP, type OrgTotals } from "@/lib/orgAnalyticsMetrics";
import { OrgPageHeader } from "@/components/dashboard/org/OrgPageHeader";
import { DeltaNote, EventsTable, fmt, PeriodChart, percent, RepeatCard } from "@/components/org-analytics/OrgAnalyticsSections";
import { FilterBar, filterCount } from "@/components/org-analytics/FilterBar";
import { ApprovalCard, AttendanceAnswersCard, AudienceMixCard, NewReturningCard, StatusMixCard, WaitlistCard } from "@/components/org-analytics/AudienceCards";
import { HeatmapCard, LeadTimeCard, SignupsChart, WeekdayCard } from "@/components/org-analytics/TimingCards";
import { GroupTable, TopEventsCard } from "@/components/org-analytics/CompareCards";
import { TrafficCards } from "@/components/org-analytics/TrafficCard";
import { HelpLink } from "@/components/help/HelpLink";
import { groupIdsOfEvents, loadOrgPageVisits } from "@/lib/pageAnalytics/read";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { Callout, EmptyState, StatTile } from "@/components/ui/display";
import { NavTabs } from "@/components/ui/tabs";
import { FollowersCard } from "@/components/org-analytics/FollowersCard";
import { loadFollowerGrowth } from "@/lib/core/followers";

export const metadata: Metadata = { title: "Analytics", robots: { index: false, follow: false } };

type Props = { params: Promise<{ orgSlug: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Rows shown in the events table; the CSV holds every row in the window. */
const TABLE_ROWS = 100;

function noticeText(notice: OrgAnalyticsNotice, orgTimeZone: string) {
  switch (notice.code) {
    case "invalid-dates":
      return `${notice.message} Showing the last 12 months instead.`;
    case "clamped-to-today":
      return "Activity can't happen in the future, so the period ends today.";
    case "invalid-tz":
      return `That time zone isn't recognised, so dates are in ${orgTimeZone}.`;
  }
}

/**
 * Organisation analytics: counts across the organisation's events and series
 * dates for a period, with event and people filters, in tabs. Owners and
 * admins only, checked here as well as in the segment layout; every query
 * is scoped by the organisation id. Every state is in the URL.
 */
export default async function OrgAnalyticsPage({ params, searchParams }: Props) {
  const { orgSlug } = await params;
  const query = await searchParams;
  const { organisation, userId } = await requireOrgPermission(orgSlug, "analytics.view");
  const now = new Date();

  const [profile, orgTimeZone, tagOptions, groupOptions, countingOn, followerGrowth] = await Promise.all([
    prisma.organisation.findUniqueOrThrow({ where: { id: organisation.id }, select: { logoUrl: true } }),
    loadOrgDefaultTimeZone(organisation.id),
    loadOrgTagOptions(organisation.id),
    loadOrgGroupOptions(organisation.id),
    isPageAnalyticsEnabled(),
    // Followers (docs/FOLLOWERS.md): the whole organisation, independent of the filters.
    loadFollowerGrowth(organisation.id, now),
  ]);
  const parsed = parseOrgAnalyticsFilters(query, { orgTimeZone, now });
  const notices = [...parsed.notices];
  let filters: OrgAnalyticsFilters = parsed.filters;
  if (!(await databaseKnowsTimeZone(filters.tz))) {
    // Intl knows it but PostgreSQL does not: use the organisation's zone.
    filters = { ...filters, tz: orgTimeZone, tzExplicit: false };
    notices.push({ code: "invalid-tz" });
  }
  filters = await resolveGroupFilter(organisation.id, filters);
  const window = resolveWindow(filters, now);

  const base = `/dashboard/${organisation.slug}/analytics`;
  const csvBase = `/api/exports/orgs/${organisation.slug}/analytics`;
  const allowed = await checkRateLimitById("orgAnalyticsView", `user:${userId}`, { memoryWhenUnavailable: true });
  let data: OrgAnalyticsViewData | null = null;
  let timedOut = false;
  if (allowed) {
    try {
      data = await withAnalyticsSnapshot((db) => loadOrgAnalyticsView(db, organisation.id, filters, window, now));
    } catch (error) {
      if (!(error instanceof OrgAnalyticsTimeoutError)) throw error;
      timedOut = true;
    }
  }
  const visits =
    data && filters.view === "traffic" && data.trafficEventIds
      ? await loadOrgPageVisits(
          data.trafficEventIds,
          now,
          // The group pages of the event groups these events belong to (docs/EVENT_GROUPS.md, "Page visits").
          await groupIdsOfEvents(organisation.id, data.trafficEventIds),
          { fromDay: window.fromDay, toDay: window.toDay < dayInZone(now, "UTC") ? window.toDay : dayInZone(now, "UTC") },
        )
      : null;

  const filtersOn = activeFilterNames(filters).filter((name) => name !== "crew").length > 0;
  const summary = data ? `Showing ${fmt(data.rows.length)} ${data.rows.length === 1 ? "event" : "events"}, ${window.label}${filtersOn ? `, ${filterCount(filters)} filters on` : ""}.` : "";

  return (
    <div className="flex flex-col gap-6">
      <OrgPageHeader
        organisation={{ name: organisation.name, slug: organisation.slug, logoUrl: profile.logoUrl }}
        title="Analytics"
        description="How your events are doing together: guests, turnout, feedback, timing and people who come back. Counts only, never names."
        actions={<HelpLink article="organisations/analytics" />}
      />

      <FilterBar base={base} csvBase={csvBase} filters={filters} window={window} orgTimeZone={orgTimeZone} tagOptions={tagOptions} groupOptions={groupOptions} now={now} showCsv={Boolean(data?.rows.length)} />

      <p className="sr-only" aria-live="polite">
        {summary}
      </p>

      {notices.map((notice) => (
        <Callout key={notice.code} tone={notice.code === "clamped-to-today" ? "info" : "warning"}>
          {noticeText(notice, orgTimeZone)}
        </Callout>
      ))}

      <NavTabs label="Analytics sections" items={VIEWS.map((view) => ({ href: orgAnalyticsHref(base, filters, { view }), label: VIEW_LABELS[view], active: view === filters.view }))} />

      {filters.view === "overview" ? <FollowersCard growth={followerGrowth} /> : null}

      {!allowed ? (
        <Callout tone="warning" role="status">
          You&apos;re moving fast: wait a moment, then reload the page.
        </Callout>
      ) : timedOut ? (
        <Callout tone="warning" role="status" title="Too much to count for this period">
          Choose a shorter period or fewer filters, then try again.
        </Callout>
      ) : data ? (
        <ViewBody data={data} filters={filters} window={window} base={base} orgSlug={organisation.slug} now={now} visits={visits} countingOff={!countingOn} filtersOn={filtersOn} />
      ) : null}
    </div>
  );
}

function Captions({ data, filters }: { data: OrgAnalyticsViewData; filters: OrgAnalyticsFilters }) {
  const lines: string[] = [];
  if (filters.crew === "exclude") lines.push("Crew are left out of every number.");
  if (data.seriesLeftOut && seriesExcluded(filters)) lines.push("Series dates are left out: they have no tags, format, team registration or group.");
  if (filters.cohort !== "all") lines.push(filters.range === "all" ? "New or returning needs a start date, so it is off for All time." : "Passes and children can't be told apart across events, so they are left out of new or returning.");
  if ((filters.people !== "all" || filters.cohort !== "all") && (filters.view === "overview" || filters.view === "events")) lines.push("Anonymous feedback isn't counted while people are filtered.");
  if (data.truncated) lines.push("This period has a very large number of events, so only the most recent ones are counted. Choose a shorter period to count them all.");
  if (lines.length === 0) return null;
  return (
    <ul className="flex flex-col gap-0.5 text-caption text-ink-muted" data-testid="org-analytics-captions">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function KeyNumbers({ totals, previous, window, filters }: { totals: OrgTotals; previous: OrgTotals | null; window: OrgAnalyticsWindow; filters: OrgAnalyticsFilters }) {
  const label = window.compare?.label ?? "";
  const compare = (current: number, before: number | undefined) => (previous && before != null ? countDelta(current, before) : undefined);
  if (filters.basis === "activity") {
    return (
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Key numbers">
        <li>
          <StatTile label="Events with activity" value={fmt(totals.events)} hint={<DeltaNote delta={compare(totals.events, previous?.events)} label={label} />} />
        </li>
        <li>
          <StatTile label="Registrations made" value={fmt(totals.responded)} hint={<><span className="block">{fmt(totals.going)} confirmed</span><DeltaNote delta={compare(totals.responded, previous?.responded)} label={label} /></>} />
        </li>
        <li>
          <StatTile label="Check-ins" value={fmt(totals.checkedIn)} hint={<><span className="block">Turnout is measured per event: switch to Events held in</span><DeltaNote delta={compare(totals.checkedIn, previous?.checkedIn)} label={label} /></>} />
        </li>
        <li>
          <StatTile label="Feedback" value={fmt(totals.feedback)} hint={<><span className="block">Responses sent in the period</span><DeltaNote delta={compare(totals.feedback, previous?.feedback)} label={label} /></>} />
        </li>
      </ul>
    );
  }
  return (
    <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Key numbers">
      <li>
        <StatTile label="Events" value={fmt(totals.events)} hint={<><span className="block">{fmt(totals.responded)} registrations</span><DeltaNote delta={compare(totals.events, previous?.events)} label={label} /></>} />
      </li>
      <li>
        <StatTile label="Going" value={fmt(totals.going)} hint={<><span className="block">{fmt(totals.checkedIn)} checked in</span><DeltaNote delta={compare(totals.going, previous?.going)} label={label} /></>} />
      </li>
      <li>
        <StatTile
          label="Turnout"
          value={percent(totals.turnout)}
          hint={
            <>
              <span className="block">{totals.turnout == null ? "Shows once an event has ended" : `${fmt(totals.noShows ?? 0)} going but not checked in`}</span>
              <DeltaNote delta={previous ? rateDelta(totals.turnout, previous.turnout, previous.finishedGoing) : undefined} label={label} />
            </>
          }
          progress={totals.turnout == null ? undefined : { value: totals.turnout, max: 100, tone: "success" }}
        />
      </li>
      <li>
        <StatTile
          label="Feedback"
          value={fmt(totals.feedback)}
          hint={
            <>
              <span className="block">{totals.feedbackRate == null ? "No feedback forms yet" : `${totals.feedbackRate}% of people checked in replied`}</span>
              <DeltaNote delta={previous ? rateDelta(totals.feedbackRate, previous.feedbackRate, previous.feedbackBase) : undefined} label={label} />
            </>
          }
        />
      </li>
    </ul>
  );
}

function ViewBody({
  data,
  filters,
  window,
  base,
  orgSlug,
  now,
  visits,
  countingOff,
  filtersOn,
}: {
  data: OrgAnalyticsViewData;
  filters: OrgAnalyticsFilters;
  window: OrgAnalyticsWindow;
  base: string;
  orgSlug: string;
  now: Date;
  visits: Awaited<ReturnType<typeof loadOrgPageVisits>>;
  countingOff: boolean;
  filtersOn: boolean;
}) {
  const held = filters.basis === "held";
  if (data.rows.length === 0 && filters.view !== "traffic") {
    if (filtersOn) {
      return (
        <EmptyState
          icon={<BarChart3 />}
          title="Nothing matches these filters"
          action={
            <>
              <Link href={orgAnalyticsHref(base, clearedFilters(filters))} className="font-semibold text-ink underline underline-offset-4">
                Clear filters
              </Link>
              <Link href={orgAnalyticsHref(base, filters, { range: "12m", from: null, to: null })} className="font-semibold text-ink underline underline-offset-4">
                Try the last 12 months
              </Link>
            </>
          }
        >
          No events in this period ({window.label}) match the filters you chose.
        </EmptyState>
      );
    }
    return held ? (
      <EmptyState icon={<BarChart3 />} title="No events in this period">
        Events and series dates show up here once they have started{window.includesFuture ? ", or when they are coming up within the dates you chose" : ""}. Drafts and cancelled events are left out.
      </EmptyState>
    ) : (
      <EmptyState icon={<BarChart3 />} title="No sign-ups in this period">
        Nobody registered or was checked in at your events during these dates.
      </EmptyState>
    );
  }

  // Children: when fewer than 5 match in all, every number would point at a child.
  if (filters.people === "children" && data.totals.responded > 0 && data.totals.responded < SMALL_GROUP) {
    return (
      <EmptyState icon={<BarChart3 />} title="Fewer than 5 people match">
        So these numbers are hidden. Choose a longer period or fewer filters.
      </EmptyState>
    );
  }

  const hideSmall = filters.people === "children";
  const captions = <Captions data={data} filters={filters} />;

  switch (filters.view) {
    case "overview": {
      const overview = data.overview!;
      return (
        <>
          <KeyNumbers totals={data.totals} previous={data.previous} window={window} filters={filters} />
          {data.previous && data.totals.unfinished > 0 ? <p className="text-caption text-ink-muted">This period has events still running or coming up, so some numbers are still growing.</p> : null}
          {captions}
          {overview.columns ? (
            <PeriodChart unit={overview.plan.unit} columns={overview.columns} timeZone={filters.tz} />
          ) : (
            <SignupsChart plan={overview.plan} columns={overview.activity ?? []} timeZone={filters.tz} title="Sign-ups over time" caption={`Registrations made (light) and confirmed (dark) per ${overview.plan.unit}, at any event (${filters.tz}).`} />
          )}
          <TopEventsCard top={overview.top} orgSlug={orgSlug} held={held} />
        </>
      );
    }
    case "audience": {
      const audience = data.audience!;
      return (
        <>
          {captions}
          <div className="grid gap-5 lg:grid-cols-2">
            <StatusMixCard status={audience.status} />
            <AudienceMixCard mix={audience.mix} crewIncluded={filters.crew === "include"} />
            <NewReturningCard cohorts={audience.cohorts} />
            <RepeatCard repeat={audience.repeat} />
            <WaitlistCard waitlist={audience.waitlist} />
            <ApprovalCard approval={audience.approval} />
            <AttendanceAnswersCard answers={audience.answers} />
          </div>
        </>
      );
    }
    case "timing": {
      const timing = data.timing!;
      return (
        <>
          {captions}
          {timing.plan ? (
            <SignupsChart
              plan={timing.plan}
              columns={timing.signups}
              timeZone={filters.tz}
              title="Registrations over time"
              caption={held ? `When people registered for these events: made (light) and confirmed (dark) per ${timing.plan.unit} (${filters.tz}).` : `Registrations made (light) and confirmed (dark) per ${timing.plan.unit} (${filters.tz}).`}
            />
          ) : null}
          <HeatmapCard cells={timing.heatmap} timeZone={filters.tz} hideSmall={hideSmall} />
          <div className="grid items-start gap-5 lg:grid-cols-2">
            <LeadTimeCard leadTime={timing.leadTime} hideSmall={hideSmall} />
            {held ? <WeekdayCard weekdays={timing.weekdays} /> : null}
          </div>
        </>
      );
    }
    case "events": {
      const events = data.events!;
      const sorted = sortOrgRows(data.rows, filters.sort, now);
      return (
        <>
          {captions}
          <EventsTable rows={sorted.slice(0, TABLE_ROWS)} total={data.rows.length} sort={filters.sort} sortHref={(sort) => orgAnalyticsHref(base, filters, { sort })} orgSlug={orgSlug} now={now} basis={filters.basis} />
          <GroupTable id="org-analytics-tags-title" title="By tag" caption="An event with several tags counts once under each. Series dates have no tags and are left out." groups={events.tags} firstColumn="Tag" held={held} />
          <div className="grid gap-5 lg:grid-cols-2">
            <GroupTable id="org-analytics-format-title" title="Online or in person" caption="Series dates count as in person." groups={events.formats} firstColumn="Format" held={held} />
            <GroupTable id="org-analytics-privacy-title" title="By privacy" caption="How each kind of event did." groups={events.privacy} firstColumn="Privacy" held={held} />
          </div>
        </>
      );
    }
    case "traffic":
      return visits ? (
        <TrafficCards visits={visits} countingOff={countingOff} label={window.label} />
      ) : (
        <EmptyState icon={<BarChart3 />} title="No page visits counted">
          {countingOff ? "Counting is turned off on this Yuyu site." : "Visits to your events' public pages show up here once they are counted. Series dates have no counted page."}
        </EmptyState>
      );
  }
}
