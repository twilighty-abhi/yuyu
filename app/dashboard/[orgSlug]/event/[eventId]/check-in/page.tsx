import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { EventPermission } from "@prisma/client";
import { orgPermissionsFor, requireOrgDashboardAccess } from "@/lib/permissions";
import { canAccessEvent } from "@/lib/eventAccess";
import { eventCapabilities } from "@/lib/eventDashboard/capabilities";
import { EventCheckInClient } from "@/components/checkin/EventCheckInClient";
import { CheckInStationSettings } from "@/components/checkin/CheckInStationSettings";
import { getRequestOrigin } from "@/lib/publicUrl";
import { EventManageHeader } from "@/components/dashboard/EventManageHeader";
import { CheckInListDesk } from "@/components/checkin/CheckInListDesk";
import { CheckInListSwitcher } from "@/components/checkin/CheckInListSwitcher";
import { loadCheckInListRosterPage, loadCheckInLists } from "@/lib/eventDashboard/checkInLists";
import { listRecentCheckIns } from "@/lib/checkInRecent";
import { deskCheckInDay, loadCheckInStats } from "@/lib/checkInDayState";
import { currentCheckInDay, eventCheckInDays } from "@/lib/checkInDays";
import { allowsWalkIns, takesStandaloneWalkIns } from "@/lib/walkInRules";
import { loadDoorQuestions } from "@/lib/core/standaloneWalkIns";
import { isStationExpired } from "@/lib/checkInStation";
import { loadSharedBadgeDesign } from "@/lib/core/badgeDesigns";
import { eventHasShifts } from "@/lib/core/crewShifts";
import { ShiftCheckInDesk } from "@/components/checkin/ShiftCheckInDesk";
import { QuickScanDesk } from "@/components/checkin/QuickScanDesk";
import { loadListSession, loadRoomScreen, loadSessionListOptions, loadSessionRooms } from "@/lib/core/sessionCheckIn";
import { groupSessionListsByRoom } from "@/lib/sessionCheckIn";

type Props = {
  params: Promise<{ orgSlug: string; eventId: string }>;
  searchParams: Promise<{ list?: string | string[]; day?: string | string[]; mode?: string | string[]; room?: string | string[] }>;
};

export const metadata = { title: "Event check-in", robots: { index: false, follow: false } };

export default async function EventCheckInPage({ params, searchParams }: Props) {
  const { orgSlug, eventId } = await params;
  const { list: listParam, day: dayParam, mode: modeParam, room: roomParam } = await searchParams;
  const access = await requireOrgDashboardAccess(orgSlug);
  const { organisation } = access;

  const [event, organisationBrand] = await Promise.all([
    prisma.event.findFirst({
      where: { id: eventId, organisationId: organisation.id },
      include: { page: { select: { accentColor: true } } },
    }),
    prisma.organisation.findUnique({
      where: { id: organisation.id },
      select: { logoUrl: true },
    }),
  ]);
  if (!event) notFound();
  // canAccessEvent: an organisation permission covering CHECK_IN (events.manage, guests.manage) or the grant.
  if (!(await canAccessEvent({ userId: access.userId, organisationId: organisation.id, eventId: event.id, permission: EventPermission.CHECK_IN }))) notFound();

  const orgPermissions = access.membership ? orgPermissionsFor(access.membership) : null;
  const grant = orgPermissions?.has("events.manage")
    ? null
    : await prisma.eventCollaborator.findFirst({ where: { eventId: event.id, userId: access.userId }, select: { permissions: true } });
  const capabilities = eventCapabilities(orgPermissions, grant?.permissions ?? []);
  const header = (
    <EventManageHeader
      back={{ href: `/dashboard/${organisation.slug}/event/${event.id}`, label: "Back to event" }}
      event={{ title: event.title, status: event.status, privacyType: event.privacyType, startDateTime: event.startDateTime, endDateTime: event.endDateTime, timezone: event.timezone, checkInDayStartMinute: event.checkInDayStartMinute, accentColor: event.page?.accentColor }}
    />
  );

  // Custom check-in lists: "Entry" is the unchanged desk below; a selected
  // open list swaps in its own desk. Archived lists are hidden from the desk.
  // Session lists (docs/SESSION_CHECK_IN.md) are picked by session or by room.
  const [lists, hasShifts, sessionOptions, rooms] = await Promise.all([loadCheckInLists(event.id), eventHasShifts(event.id), loadSessionListOptions(event.id), loadSessionRooms(event.id)]);
  const openLists = lists.filter((list) => !list.archived);
  const customLists = lists.filter((list) => list.sessionId === null);
  const openCustomLists = openLists.filter((list) => list.sessionId === null);
  const selectedId = typeof listParam === "string" ? listParam : null;
  const selectedList = selectedId ? openLists.find((list) => list.id === selectedId) ?? null : null;
  const selectedRoom = !selectedList && typeof roomParam === "string" ? rooms.find((room) => room.id === roomParam) ?? null : null;
  // Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): scanning crew tickets into their shifts.
  const shiftMode = hasShifts && modeParam === "shifts" && !selectedList && !selectedRoom;
  const deskPath = `/dashboard/${organisation.slug}/event/${event.id}/check-in`;
  const sessions = sessionOptions.length > 0 || rooms.length > 0
    ? { groups: groupSessionListsByRoom(sessionOptions), rooms, selectedListId: selectedList?.sessionId ? selectedList.id : null, selectedRoomId: selectedRoom?.id ?? null, timeZone: event.timezone }
    : null;
  const switcher = openCustomLists.length > 0 || capabilities.canManageCheckInLists || hasShifts || sessions ? (
    <CheckInListSwitcher
      deskPath={deskPath}
      lists={openCustomLists}
      selectedId={selectedList && !selectedList.sessionId ? selectedList.id : null}
      manage={capabilities.canManageCheckInLists ? { organisationSlug: organisation.slug, eventId: event.id, lists: customLists, perDayAvailable: event.dailyCheckIn, canManageStation: capabilities.canManageCheckInStation } : null}
      shifts={hasShifts ? { active: shiftMode } : null}
      sessions={sessions}
    />
  ) : null;

  if (selectedRoom) {
    const screen = await loadRoomScreen(event.id, selectedRoom.id);
    return (
      <div className="flex flex-col gap-6">
        {header}
        {switcher}
        <QuickScanDesk
          key={selectedRoom.id}
          transport={{ kind: "desk", organisationSlug: organisation.slug, eventId: event.id }}
          target={{ kind: "room", room: selectedRoom, windows: screen.windows }}
          timeZone={event.timezone}
          canOverride
          serverNow={screen.asOf}
        />
      </div>
    );
  }

  if (shiftMode) {
    return (
      <div className="flex flex-col gap-6">
        {header}
        {switcher}
        <ShiftCheckInDesk organisationSlug={organisation.slug} eventId={event.id} timeZone={event.timezone} />
      </div>
    );
  }

  if (selectedList) {
    const [roster, session] = await Promise.all([loadCheckInListRosterPage(event.id, selectedList), selectedList.sessionId ? loadListSession(event.id, selectedList.id) : null]);
    return (
      <div className="flex flex-col gap-6">
        {header}
        {switcher}
        <CheckInListDesk
          key={selectedList.id}
          organisationSlug={organisation.slug}
          eventId={event.id}
          timeZone={event.timezone}
          list={selectedList}
          initialRoster={roster}
          session={session}
          canManage={capabilities.canManageCheckInLists}
        />
      </div>
    );
  }

  // Per-day check-in (docs/DAILY_CHECK_IN.md): the desk works on `?day=` (one
  // of the event's days) or today; an unknown day falls back to today.
  const requestedDay = typeof dayParam === "string" ? dayParam : null;
  const resolvedDay = deskCheckInDay(event, requestedDay);
  const dailyDay = !event.dailyCheckIn ? null : resolvedDay.ok ? resolvedDay.day : currentCheckInDay(event);
  const [stats, recentPage, registrationForm, sharedBadgeDesign] = await Promise.all([
    loadCheckInStats(event, dailyDay),
    // The first page of Recent check-ins; "Load more" pages through loadRecentCheckIns.
    listRecentCheckIns(event.id, null, dailyDay?.date ?? null),
    prisma.eventRegistrationForm.findUnique({
      where: { eventId: event.id },
      select: {
        fields: {
          select: { key: true, label: true },
          orderBy: { sortOrder: "asc" },
        },
      },
    }),
    loadSharedBadgeDesign(event, organisation.name),
  ]);

  const origin = await getRequestOrigin();
  const stationExpired = isStationExpired(event);
  const stationUrl = `${origin}/${organisation.slug}/${event.slug}/check-in`;
  return (
    <div className="flex flex-col gap-6">
      {header}
      {switcher}
      <EventCheckInClient
        organisationSlug={organisation.slug}
        organisationName={organisation.name}
        organisationLogoUrl={organisationBrand?.logoUrl ?? null}
        eventId={event.id}
        eventTitle={event.title}
        registrationFields={registrationForm?.fields ?? []}
        teamEvent={event.registrationMode === "TEAM"}
        stats={{ confirmed: stats.confirmed, checkedIn: stats.checkedIn, ...(dailyDay ? { checkedInAnyDay: stats.checkedInAnyDay } : {}) }}
        checkInDay={dailyDay}
        checkInDays={dailyDay ? eventCheckInDays(event) : []}
        todayCheckInDate={dailyDay ? currentCheckInDay(event).date : undefined}
        dayFromUrl={Boolean(dailyDay && resolvedDay.ok && requestedDay)}
        recent={recentPage.rows}
        recentNextCursor={recentPage.nextCursor}
        attendeeExportHref={capabilities.canExportAttendees ? `/api/exports/events/${event.id}/attendees` : null}
        walkIns={event.eventGroupId && allowsWalkIns(event) ? { canOverride: capabilities.canManageRegistrations } : null}
        standaloneWalkIns={takesStandaloneWalkIns(event) && event.status === "PUBLISHED" ? { canOverride: capabilities.canManageRegistrations, questions: await loadDoorQuestions(event.id) } : null}
        capacity={event.capacity}
        sharedBadgeDesign={sharedBadgeDesign}
        canSaveBadgeDesign
        badgePrintHref={`${deskPath}/badges`}
      />
      {capabilities.canManageCheckInStation ? <CheckInStationSettings organisationSlug={organisation.slug} eventId={event.id} stationUrl={stationUrl} enabled={Boolean(event.checkInStationPinHash) && !stationExpired} expired={stationExpired} /> : null}
    </div>
  );
}
