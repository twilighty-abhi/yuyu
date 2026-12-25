import Link from "next/link";
import { ArrowUpRight, QrCode } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EventManageHeader, type EventHeaderStat } from "@/components/dashboard/EventManageHeader";
import { EventReportDownloadButton } from "@/components/reports/EventReportDownloadButton";
import { CopyEventLink } from "@/components/dashboard/home/CopyEventLink";
import { EventDashboardTabs } from "@/components/event-dashboard/EventDashboardTabs";
import { EventGroupNotice } from "@/components/event-groups/EventGroupNotice";
import { RetentionNotice } from "@/components/event-dashboard/RetentionNotice";
import { OverviewPanel } from "@/components/event-dashboard/panels/OverviewPanel";
import { GuestsPanel } from "@/components/event-dashboard/panels/GuestsPanel";
import { EventPagePanel } from "@/components/event-dashboard/panels/EventPagePanel";
import { EmailsPanel } from "@/components/event-dashboard/panels/EmailsPanel";
import { CheckInPanel } from "@/components/event-dashboard/panels/CheckInPanel";
import { FeedbackPanel } from "@/components/event-dashboard/panels/FeedbackPanel";
import { AnalyticsPanel } from "@/components/event-dashboard/panels/AnalyticsPanel";
import { SettingsPanel } from "@/components/event-dashboard/panels/SettingsPanel";
import { JudgingPanel } from "@/components/event-dashboard/panels/JudgingPanel";
import { JudgeWorkspace } from "@/components/event-dashboard/judging/JudgeWorkspace";
import { ProposalReviewCard } from "@/components/proposal-review/ProposalReviewCard";
import { loadEventDashboard } from "@/lib/eventDashboard/context";
import { eventUsesJudging } from "@/lib/eventDashboard/judging";
import { loadCapacityUsed, loadRsvpStatusCounts } from "@/lib/eventDashboard/data";
import { peopleCount, teamUnitNoun } from "@/lib/teamCapacityDisplay";
import { activeEventTab, type EventTab } from "@/lib/eventDashboard/tabs";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";

type Props = {
  params: Promise<{ orgSlug: string; eventId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * The one panel this request renders. Each panel loads its own data, and some
 * are expensive on large events (Judging ranks every score; Guests, Check-in
 * and Analytics read the registrations), so only the tab in `?tab=` is
 * rendered; the tab bar navigates to load another.
 */
function activePanel(tab: EventTab, ctx: EventDashboardContext, showJudging: boolean) {
  switch (tab) {
    case "guests": return <GuestsPanel ctx={ctx} />;
    case "page": return <EventPagePanel ctx={ctx} />;
    case "emails": return <EmailsPanel ctx={ctx} />;
    case "check-in": return <CheckInPanel ctx={ctx} />;
    case "judging": return showJudging ? <JudgingPanel ctx={ctx} /> : null;
    case "feedback": return <FeedbackPanel ctx={ctx} />;
    case "analytics": return <AnalyticsPanel ctx={ctx} />;
    case "settings": return <SettingsPanel ctx={ctx} judgingInUse={showJudging} />;
    case "overview": return <OverviewPanel ctx={ctx} />;
  }
}

export const metadata = { title: "Manage event", robots: { index: false, follow: false } };

export default async function EventManagePage({ params, searchParams }: Props) {
  const [{ orgSlug, eventId }, query] = await Promise.all([params, searchParams]);
  const ctx = await loadEventDashboard(orgSlug, eventId);
  const { organisation, event, permissions } = ctx;

  // A JUDGE-only collaborator sees the judging workspace and nothing else:
  // no tabs, header stats, page link, or check-in (docs/HACKATHON.md). A
  // REVIEW_PROPOSALS-only collaborator (perhaps also a judge) sees the same
  // bare page with the proposal review link (docs/SPEAKER_CALL.md).
  if (permissions.isJudgeOnly || permissions.isReviewerOnly) {
    return (
      <div className="flex flex-col gap-6">
        <EventManageHeader
          back={{ href: `/dashboard/${organisation.slug}`, label: "Your events" }}
          event={{
            title: event.title,
            status: event.status,
            privacyType: event.privacyType,
            startDateTime: event.startDateTime,
            endDateTime: event.endDateTime,
            timezone: event.timezone,
            checkInDayStartMinute: event.checkInDayStartMinute,
            accentColor: event.page?.accentColor,
          }}
        />
        {permissions.canReviewProposals ? <ProposalReviewCard userId={ctx.userId} organisationSlug={organisation.slug} eventId={event.id} /> : null}
        {permissions.isJudgeOnly ? <JudgeWorkspace ctx={ctx} /> : null}
      </div>
    );
  }

  // Live numbers in the header are registration data (admins and MANAGE_REGISTRATIONS).
  const teamMode = event.registrationMode === "TEAM";
  const [counts, capacityUsed] = permissions.canManageRegistrations
    ? await Promise.all([loadRsvpStatusCounts(event.id), loadCapacityUsed(event.id, event.registrationMode)])
    : [null, null];
  // Crew (docs/CREW.md) are going but take no place, so they are named beside the places.
  const crewNote = counts?.crew ? `${counts.crew} crew` : null;
  // TEAM events: capacity counts units (teams plus solo registrants), people are shown beside it.
  const placesStat: EventHeaderStat | null =
    counts && teamMode && capacityUsed != null
      ? {
          label: "Places taken",
          value: event.capacity ? `${capacityUsed} / ${event.capacity}` : capacityUsed,
          detail: [teamUnitNoun(event.soloPolicy, event.capacity ?? capacityUsed), `${peopleCount(counts.confirmed)} going`, crewNote].filter(Boolean).join(" · "),
          meter: event.capacity ? { filled: capacityUsed, total: event.capacity, tone: "accent" } : undefined,
        }
      : null;
  const stats: EventHeaderStat[] | undefined = counts
    ? [
        placesStat ?? {
          label: "Going",
          value: event.capacity && capacityUsed != null ? `${capacityUsed} / ${event.capacity}` : counts.confirmed,
          detail: crewNote ? (event.capacity ? `+ ${crewNote} · ${counts.confirmed} going` : `incl. ${crewNote}`) : undefined,
          meter: event.capacity && capacityUsed != null ? { filled: capacityUsed, total: event.capacity, tone: "accent" } : undefined,
        },
        { label: "Waitlist", value: counts.waitlisted },
        { label: "To approve", value: counts.pendingApproval },
        { label: "Checked in", value: counts.checkedIn, meter: counts.confirmed ? { filled: counts.checkedIn, total: counts.confirmed, tone: "success" } : undefined },
      ]
    : undefined;

  // Judging tab: only on events that use judging, so ordinary events keep
  // eight tabs. Until then owners and admins turn submissions on in Settings.
  const showJudging = (permissions.canManageJudging || permissions.canJudge) && (await eventUsesJudging(ctx));
  const hiddenTabs: EventTab[] = showJudging ? [] : ["judging"];
  const tab = activeEventTab(query.tab, hiddenTabs);

  const publicPath = `/${organisation.slug}/${event.slug}`;
  return (
    <div className="flex flex-col gap-6">
      <EventManageHeader
        back={{ href: `/dashboard/${organisation.slug}`, label: "All events" }}
        event={{
          title: event.title,
          status: event.status,
          privacyType: event.privacyType,
          startDateTime: event.startDateTime,
          endDateTime: event.endDateTime,
          timezone: event.timezone,
          checkInDayStartMinute: event.checkInDayStartMinute,
          location: event.location,
          isOnline: event.isOnline,
          accentColor: event.page?.accentColor,
        }}
        stats={stats}
        actions={
          <>
            {permissions.canDownloadReports && event.endDateTime < ctx.now ? <EventReportDownloadButton href={`/api/reports/event/${event.id}`} /> : null}
            <Button asChild variant="secondary">
              <Link href={publicPath}>
                View page
                <ArrowUpRight aria-hidden className="size-4" />
              </Link>
            </Button>
            {event.status === "PUBLISHED" ? <CopyEventLink path={publicPath} title={event.title} compact /> : null}
            {permissions.canCheckIn ? (
              <Button asChild variant="accent">
                <Link href={`/dashboard/${organisation.slug}/event/${event.id}/check-in`}>
                  <QrCode aria-hidden className="size-[18px]" />
                  Open check-in
                </Link>
              </Button>
            ) : null}
          </>
        }
      />

      {event.eventGroupId ? (
        <EventGroupNotice organisationId={organisation.id} organisationSlug={organisation.slug} eventId={event.id} canManageGroups={permissions.canEditRegistrationForm} />
      ) : null}

      {/* Reviewers who don't run the call; owners and admins reach review from the call's page. */}
      {permissions.canReviewProposals && !permissions.isAdmin ? <ProposalReviewCard userId={ctx.userId} organisationSlug={organisation.slug} eventId={event.id} /> : null}

      {permissions.canManageRegistrations ? (
        <RetentionNotice organisationId={organisation.id} eventId={event.id} timezone={event.timezone} now={ctx.now} />
      ) : null}

      <EventDashboardTabs
        badges={{ guests: counts?.pendingApproval ?? 0 }}
        hidden={hiddenTabs}
        activeTab={tab}
        panels={{ [tab]: activePanel(tab, ctx, showJudging) }}
      />
    </div>
  );
}
