import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadRegistrationFields } from "@/lib/eventDashboard/data";
import { loadAttendeesFirstPage, loadGroupChoiceQuestions } from "@/lib/eventDashboard/attendees";
import { loadEventInvitesFirstPage } from "@/lib/eventDashboard/invites";
import { loadEventTeams } from "@/lib/eventDashboard/teams";
import { loadEventCrew } from "@/lib/eventDashboard/crew";
import { loadEventShiftBoard } from "@/lib/eventDashboard/shifts";
import { loadSavedViewsForDashboard } from "@/lib/eventDashboard/savedViews";
import { EventInvitePanel } from "@/components/invites/EventInvitePanel";
import { SubTabs, type SubTab } from "../SubTabs";
import { GuestsPeople } from "./GuestsPeople";
import { GuestsTeams } from "./GuestsTeams";
import { GuestsCrew } from "./GuestsCrew";
import { GuestsShifts } from "./GuestsShifts";
import { NoPermission } from "./shared";

export async function GuestsPanel({ ctx }: { ctx: EventDashboardContext }) {
  const { event, permissions, organisation } = ctx;
  const teamMode = event.registrationMode === "TEAM";
  const teamsAllowed = teamMode && permissions.canManageRegistrations;
  // Every list here is paged on the server; only first pages load with the panel.
  const [attendees, fields, invites, teamsPage, savedViews, crew, groupChoiceQuestions, shiftBoard] = await Promise.all([
    permissions.canManageRegistrations ? loadAttendeesFirstPage(ctx) : Promise.resolve(null),
    loadRegistrationFields(event.id),
    permissions.canManageInvitations ? loadEventInvitesFirstPage(event.id, organisation.id) : Promise.resolve(null),
    teamsAllowed ? loadEventTeams(ctx) : Promise.resolve(null),
    loadSavedViewsForDashboard(ctx),
    permissions.canManageRegistrations ? loadEventCrew(ctx) : Promise.resolve(null),
    permissions.canManageRegistrations ? loadGroupChoiceQuestions(ctx) : Promise.resolve([]),
    permissions.canManageVolunteers ? loadEventShiftBoard(ctx) : Promise.resolve(null),
  ]);
  // Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): only for people who manage
  // them. A volunteer coordinator without the guest list starts here.
  const shiftsTab: SubTab[] = shiftBoard
    ? [
        {
          value: "shifts",
          label: "Shifts",
          count: shiftBoard.shifts.length,
          content: (
            <GuestsShifts
              organisationSlug={organisation.slug}
              eventId={event.id}
              timeZone={event.timezone}
              now={ctx.now.toISOString()}
              eventStart={event.startDateTime.toISOString()}
              eventEnd={event.endDateTime.toISOString()}
              eventCancelled={event.status === "CANCELLED"}
              board={shiftBoard}
            />
          ),
        },
      ]
    : [];
  const shiftsFirst = shiftsTab.length > 0 && !permissions.canManageRegistrations;
  const teamsTab: SubTab[] = teamMode
    ? [
        {
          value: "teams",
          label: "Teams",
          count: teamsPage ? teamsPage.counts.all : undefined,
          content: teamsPage ? (
            <GuestsTeams
              organisationSlug={organisation.slug}
              eventId={event.id}
              initialPage={teamsPage}
              approvalRequired={event.privacyType === "APPROVAL_REQUIRED"}
              savedViews={savedViews.GUESTS_TEAMS ?? []}
            />
          ) : (
            <NoPermission>You do not have permission to view or manage attendee registrations.</NoPermission>
          ),
        },
      ]
    : [];
  return (
    <SubTabs
      label="Guests sections"
      items={[
        ...(shiftsFirst ? shiftsTab : []),
        {
          value: "people",
          label: "People",
          content: attendees ? (
            <GuestsPeople
              organisationSlug={organisation.slug}
              target={{ kind: "event", eventId: event.id, eventTitle: event.title }}
              timeZone={event.timezone}
              now={ctx.now.toISOString()}
              initialPage={attendees}
              registrationFields={fields}
              teamMode={teamMode}
              canUndoCheckIn={permissions.canCheckIn}
              canExport={permissions.canExportAttendees}
              canShareAttendanceLink={permissions.canSendEmails && permissions.canManageRegistrations && event.status !== "CANCELLED" && event.startDateTime > ctx.now && !event.eventGroupId}
              savedViews={savedViews.GUESTS_PEOPLE ?? []}
              groupChoiceQuestions={groupChoiceQuestions}
            />
          ) : (
            <NoPermission>You do not have permission to view or manage attendee registrations.</NoPermission>
          ),
        },
        ...teamsTab,
        {
          value: "crew",
          label: "Crew",
          count: crew ? crew.members.length : undefined,
          content: crew ? (
            <GuestsCrew organisationSlug={organisation.slug} eventId={event.id} origin={ctx.origin} crew={crew} />
          ) : (
            <NoPermission>You do not have permission to manage the crew for this event.</NoPermission>
          ),
        },
        ...(shiftsFirst ? [] : shiftsTab),
        {
          value: "invites",
          label: "Invites",
          count: invites ? invites.total : undefined,
          content: invites ? (
            <EventInvitePanel organisationSlug={organisation.slug} eventId={event.id} eventHasEnded={event.endDateTime <= ctx.now} initialPage={invites} timeZone={event.timezone} now={ctx.now.toISOString()} />
          ) : (
            <NoPermission>You do not have permission to manage invitations for this event.</NoPermission>
          ),
        },
      ]}
    />
  );
}
