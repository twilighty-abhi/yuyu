import Link from "next/link";
import { EventReportDownloadButton } from "@/components/reports/EventReportDownloadButton";
import { EmptyState } from "@/components/ui/display";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadCapacityUsed, loadRsvpStatusCounts } from "@/lib/eventDashboard/data";
import { teamCapacityLabel } from "@/lib/teamCapacityDisplay";
import { loadFeedbackCount } from "@/lib/eventDashboard/overview";
import { loadSignupDays } from "@/lib/eventDashboard/timing";
import { isCustomList, loadCheckInLists } from "@/lib/eventDashboard/checkInLists";
import { loadSessionAttendance } from "@/lib/eventDashboard/sessionAttendance";
import { SessionAttendanceCard } from "../analytics/SessionAttendanceCard";
import {
  loadArrivalQuarters,
  loadAttendanceOutcome,
  loadCheckInSources,
  loadDayCheckIns,
  loadRegistrationChoiceSummary,
  loadReturningGuests,
  loadTeamMetrics,
} from "@/lib/eventDashboard/analytics";
import {
  ArrivalsCard,
  AttendanceOutcomeCard,
  CheckInListsCard,
  FunnelCard,
  KeyNumbers,
  RegistrationAnswersCard,
  StatusMixCard,
  TeamsCard,
  TimelineCard,
  type MixPart,
} from "../analytics/AnalyticsSections";
import { arrivalWindowsFromQuarters, attendanceOutcomeSentence, busiestDayFromDays, capacityStatus, funnelSentence, funnelSteps, percentOf, signupsLastWeekFromDays, signupTimelineFromDays } from "../analytics/metrics";
import { TimingSection } from "../analytics/TimingSection";
import { ComparisonSection } from "../analytics/ComparisonSection";
import { NoPermission } from "./shared";
import { DoorOpsSection } from "../analytics/DoorOpsSection";
import { PageVisitsCard } from "@/components/analytics/PageVisitsCard";
import { loadEventPageVisits } from "@/lib/pageAnalytics/read";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { StatusHistorySection } from "../analytics/StatusHistorySection";
import { EmailReachCard } from "../analytics/EmailReachCard";
import { ShareKitReachCard } from "../analytics/ShareKitReachCard";
import { EventFormFunnelCard } from "@/components/analytics/FormFunnelCard";
import { EventFieldDropOffCard } from "@/components/analytics/FieldDropOffCard";

/** Analytics tab: registration numbers follow the RSVP actions; the PDF report stays with organisation admins. */
export async function AnalyticsPanel({ ctx }: { ctx: EventDashboardContext }) {
  const { event, permissions, now } = ctx;
  if (!permissions.canViewAnalytics) return <NoPermission>You do not have permission to see registration numbers for this event.</NoPermission>;

  // TEAM events fill capacity in units (teams plus solo registrants), not people.
  const teamMode = event.registrationMode === "TEAM";
  const ended = event.endDateTime < now;
  // Sign-ups are counted per local day in the database, up to now (or the event's end).
  const until = ended ? event.endDateTime : now;
  const [counts, feedback, signupDays, units, visits, countingOn, sessionRows] = await Promise.all([
    loadRsvpStatusCounts(event.id),
    loadFeedbackCount(event.id),
    loadSignupDays(event.id, until, event.timezone),
    teamMode ? loadCapacityUsed(event.id, event.registrationMode) : null,
    loadEventPageVisits(event.id, now),
    isPageAnalyticsEnabled(),
    // Session check-in (docs/SESSION_CHECK_IN.md): attendance per session, against stars.
    loadSessionAttendance(event.id, Boolean(event.page?.agendaEnabled)),
  ]);
  // The deeper sections are counts only (lib/eventDashboard/analytics.ts); the door ones load once check-in has started.
  const checkInStarted = counts.checkedIn > 0;
  const [checkInQuarters, sources, days, returning, lists, outcome, teams, questions] = counts.total === 0
    ? [[], null, null, null, [], null, null, []]
    : await Promise.all([
        checkInStarted ? loadArrivalQuarters(event.id) : [],
        checkInStarted ? loadCheckInSources(event.id) : null,
        checkInStarted && event.dailyCheckIn ? loadDayCheckIns(event) : null,
        checkInStarted && event.dailyCheckIn ? loadReturningGuests(event.id) : null,
        loadCheckInLists(event.id),
        loadAttendanceOutcome(event.id),
        teamMode ? loadTeamMetrics(event.id) : null,
        loadRegistrationChoiceSummary(event.id),
      ]);
  const arrivals = arrivalWindowsFromQuarters(checkInQuarters, event.timezone);
  const openLists = lists.filter((list) => !list.archived && isCustomList(list));
  const steps = funnelSteps({ responded: counts.total, going: counts.confirmed, checkedIn: counts.checkedIn, feedback, ended });
  const checkedIn = steps.find((step) => step.key === "checkedIn")!.value;
  const summary = funnelSentence({ responded: counts.total, going: counts.confirmed, checkedIn, ended });

  const parts: MixPart[] = [
    { key: "going", label: "Going", hint: "Have a place and a ticket", value: counts.confirmed, tone: "bg-success-solid" },
    { key: "waitlist", label: "Waitlist", hint: "Signed up after the event was full", value: counts.waitlisted, tone: "bg-warning-solid" },
    { key: "pending", label: "Waiting for approval", hint: "Need a decision from an organiser", value: counts.pendingApproval, tone: "bg-primary" },
    { key: "declined", label: "Declined", hint: "Declined by an organiser", value: counts.rejected, tone: "bg-danger-solid" },
  ];

  // Crew (docs/CREW.md) are going but never take a place.
  const capacity = capacityStatus(units ?? counts.confirmed - counts.crew, event.capacity);
  const capacityDetail = !capacity
    ? "No capacity limit set"
    : units != null
      ? `${teamCapacityLabel(units, event.capacity, event.soloPolicy)}${capacity.full ? " · full" : ""}`
      : capacity.full
        ? `Full · all ${event.capacity} places taken`
        : `${capacity.left} of ${event.capacity} places left`;
  const turnout = checkedIn != null ? percentOf(checkedIn, counts.confirmed) : null;
  const keyNumbers = [
    {
      key: "going",
      label: "Going",
      value: String(counts.confirmed),
      tone: "bg-success-solid",
      bar: capacity ? capacity.percent / 100 : undefined,
      detail: capacityDetail,
    },
    {
      key: "waitlist",
      label: "Waitlist",
      value: String(counts.waitlisted),
      tone: "bg-warning-solid",
      detail: counts.waitlisted ? "Waiting for a place" : "Nobody waiting",
    },
    {
      key: "pending",
      label: "Waiting for approval",
      value: String(counts.pendingApproval),
      tone: "bg-primary",
      detail: counts.pendingApproval ? "Need your decision" : "Nothing to review",
      action: counts.pendingApproval && !ended ? { tab: "guests", label: "Review" } : undefined,
    },
    {
      key: "turnout",
      label: "Turnout",
      value: turnout != null && checkedIn! <= counts.confirmed ? `${turnout}%` : checkedIn != null ? String(checkedIn) : "—",
      tone: "bg-accent",
      bar: turnout != null ? Math.min(100, turnout) / 100 : undefined,
      detail:
        checkedIn == null
          ? "Shows once check-in starts"
          : turnout != null && checkedIn <= counts.confirmed
            ? `${checkedIn} of ${counts.confirmed} going checked in`
            : `${checkedIn} checked in`,
    },
  ];

  const timeline = signupTimelineFromDays(signupDays, until, event.timezone);
  const busiest = busiestDayFromDays(signupDays, event.timezone);
  const lastWeek = ended ? null : signupsLastWeekFromDays(signupDays, until, event.timezone);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-body-ui text-ink-secondary">{ended ? "Final numbers for this event. Everything here is also in the PDF report." : "Live numbers for this event. The PDF report is ready once the event ends."}</p>
        {permissions.canDownloadReports && ended ? <EventReportDownloadButton href={`/api/reports/event/${event.id}`} label="Download report (PDF)" /> : null}
      </div>

      {counts.total === 0 ? (
        <EmptyState title="No responses yet">Numbers show up here as soon as people sign up.</EmptyState>
      ) : (
        <>
          <KeyNumbers items={keyNumbers} />
          <FunnelCard steps={steps} summary={summary} />
          <div className="grid gap-5 lg:grid-cols-2">
            <StatusMixCard parts={parts} />
            {timeline ? <TimelineCard timeline={timeline} busiest={busiest} lastWeek={lastWeek} /> : null}
          </div>
          <TimingSection ctx={ctx} />
          <ComparisonSection ctx={ctx} />
          {arrivals && sources ? <ArrivalsCard arrivals={arrivals} sources={sources} days={days} returning={returning} going={counts.confirmed} /> : null}
          <DoorOpsSection ctx={ctx} />
          {outcome || openLists.length > 0 || teams ? (
            <div className="grid gap-5 lg:grid-cols-2">
              {outcome ? <AttendanceOutcomeCard outcome={outcome} sentence={attendanceOutcomeSentence(outcome, checkInStarted)} checkInStarted={checkInStarted} /> : null}
              {openLists.length > 0 ? <CheckInListsCard lists={openLists} /> : null}
              {teams ? <TeamsCard teams={teams} /> : null}
            </div>
          ) : null}
          {sessionRows.length > 0 ? <SessionAttendanceCard rows={sessionRows} timeZone={event.timezone} /> : null}
          {questions.length > 0 ? <RegistrationAnswersCard questions={questions} /> : null}
        </>
      )}
      <StatusHistorySection ctx={ctx} />
      {visits ? <PageVisitsCard visits={visits} scope="event" countingOff={!countingOn} /> : null}
      <EmailReachCard ctx={ctx} />
      <ShareKitReachCard ctx={ctx} />
      {event.eventGroupId ? (
        // A grouped event registers only through its group's form, counted for the whole group (docs/EVENT_GROUPS.md).
        <section aria-labelledby="event-form-group-note-title" className="flex flex-col gap-1 rounded-xl border border-line bg-canvas p-5 sm:p-6">
          <h2 id="event-form-group-note-title" className="text-h4 text-ink">
            Registration form
          </h2>
          <p className="text-body-ui text-ink-secondary">
            People register for this event through its event group&apos;s form, so form numbers are counted for the whole group.{" "}
            {permissions.isAdmin ? (
              <Link href={`/dashboard/${ctx.organisation.slug}/groups/${event.eventGroupId}`} className="font-semibold underline underline-offset-4">
                See them on the group&apos;s page
              </Link>
            ) : (
              "Owners and admins can see them on the group's page."
            )}
          </p>
        </section>
      ) : (
        <>
          <EventFormFunnelCard eventId={event.id} now={now} />
          <EventFieldDropOffCard eventId={event.id} now={now} />
        </>
      )}
    </div>
  );
}
