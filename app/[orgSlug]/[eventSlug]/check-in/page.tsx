import { cookies } from "next/headers";
import { prisma } from "@/lib/db";
import { CHECK_IN_STATION_COOKIE, hasValidCheckInStationProof, isStationExpired, stationUndoSince } from "@/lib/checkInStation";
import { readSignedStationProof } from "@/lib/stationProofSignature";
import { EventCheckInClient } from "@/components/checkin/EventCheckInClient";
import { CheckInStationUnlock } from "@/components/checkin/CheckInStationUnlock";
import { listRecentCheckIns, withStationUndo } from "@/lib/checkInRecent";
import { loadCheckInStats, stationCheckInDay } from "@/lib/checkInDayState";
import type { Metadata } from "next";
import { allowsWalkIns, takesStandaloneWalkIns } from "@/lib/walkInRules";
import { loadDoorQuestions } from "@/lib/core/standaloneWalkIns";
import { maskRecentRowsForStation } from "@/lib/stationPrivacy";
import { loadSharedBadgeDesign } from "@/lib/core/badgeDesigns";
import { loadRoomScreen, loadStationListTargets } from "@/lib/core/sessionCheckIn";
import { NavTabs } from "@/components/ui/tabs";
import { QuickScanDesk } from "@/components/checkin/QuickScanDesk";

export const metadata: Metadata = { title: "Venue check-in", robots: { index: false, follow: false }, referrer: "no-referrer" };

type Props = { params: Promise<{ orgSlug: string; eventSlug: string }>; searchParams: Promise<{ list?: string | string[]; room?: string | string[] }> };

export default async function VenueCheckInStationPage({ params, searchParams }: Props) {
  const { orgSlug, eventSlug } = await params;
  const { list: listParam, room: roomParam } = await searchParams;
  // Without a valid proof every address under an organisation gets the same
  // PIN form with the same status, and nothing about the event: a station
  // that is on, one that is off, expired or on an unpublished event, an
  // invite-only event and an unknown slug look alike, as they do to the
  // unlock API (app/api/check-in/station/route.ts), which decides.
  const unlock = <StationFrame><CheckInStationUnlock organisationSlug={orgSlug} eventSlug={eventSlug} /></StationFrame>;
  const proof = (await cookies()).get(CHECK_IN_STATION_COOKIE)?.value;
  // A missing, forged or expired proof never reaches the database.
  if (!readSignedStationProof(proof)) return unlock;
  const event = await prisma.event.findFirst({ where: { slug: eventSlug, organisation: { slug: orgSlug } }, include: { organisation: { select: { slug: true, name: true, logoUrl: true } } } });
  if (!event?.checkInStationPinHash || event.status !== "PUBLISHED" || isStationExpired(event)) return unlock;
  if (!hasValidCheckInStationProof(proof, event.id, event.checkInStationSecretVersion)) return unlock;
  // Lists and room mode (docs/SESSION_CHECK_IN.md): only what an organisation
  // admin allowed for this station; the API re-checks it on every scan.
  const targets = await loadStationListTargets(event);
  const stationPath = `/${event.organisation.slug}/${event.slug}/check-in`;
  const selectedList = typeof listParam === "string" ? targets.lists.find((list) => list.id === listParam) ?? null : null;
  const selectedRoom = !selectedList && typeof roomParam === "string" ? targets.rooms.find((room) => room.id === roomParam) ?? null : null;
  const tabs = targets.lists.length > 0 || targets.rooms.length > 0 ? (
    <div className="mb-5">
      <NavTabs
        label="Check-in list"
        items={[
          { href: stationPath, label: "Entry", active: !selectedList && !selectedRoom },
          ...targets.lists.map((list) => ({ href: `${stationPath}?list=${encodeURIComponent(list.id)}`, label: list.name, active: selectedList?.id === list.id })),
          ...targets.rooms.map((room) => ({ href: `${stationPath}?room=${encodeURIComponent(room.id)}`, label: `Room: ${room.name}`, active: selectedRoom?.id === room.id })),
        ]}
      />
    </div>
  ) : null;
  if (selectedList || selectedRoom) {
    const transport = { kind: "station" as const, organisationSlug: event.organisation.slug, eventSlug: event.slug };
    const screen = selectedRoom ? await loadRoomScreen(event.id, selectedRoom.id) : null;
    const target = selectedRoom && screen
      ? { kind: "room" as const, room: selectedRoom, windows: screen.windows }
      : { kind: "list" as const, list: selectedList! };
    return <StationFrame>{tabs}<QuickScanDesk key={selectedRoom?.id ?? selectedList!.id} transport={transport} target={target} timeZone={event.timezone} canOverride={event.stationCanOverrideCapacity} serverNow={screen?.asOf ?? 0} /></StationFrame>;
  }
  // Per-day check-in: the station always works on today (docs/DAILY_CHECK_IN.md).
  const day = stationCheckInDay(event);
  // The station prints with the event's shared badge design but cannot change it.
  const [stats, recent, form, sharedBadgeDesign] = await Promise.all([
    loadCheckInStats(event, day),
    listRecentCheckIns(event.id, null, day?.date ?? null),
    prisma.eventRegistrationForm.findUnique({ where: { eventId: event.id }, select: { fields: { select: { key: true, label: true }, orderBy: { sortOrder: "asc" } } } }),
    loadSharedBadgeDesign(event, event.organisation.name),
  ]);
  // Undo is offered only on check-ins this station may take back.
  const recentRows = await withStationUndo(event.id, maskRecentRowsForStation(recent.rows), day?.date ?? null, stationUndoSince());
  return <StationFrame>{tabs}<EventCheckInClient stationMode eventSlug={event.slug} organisationSlug={event.organisation.slug} organisationName={event.organisation.name} organisationLogoUrl={event.organisation.logoUrl} eventId={event.id} eventTitle={event.title} registrationFields={form?.fields ?? []} teamEvent={event.registrationMode === "TEAM"} stats={{ confirmed: stats.confirmed, checkedIn: stats.checkedIn, ...(day ? { checkedInAnyDay: stats.checkedInAnyDay } : {}) }} checkInDay={day} todayCheckInDate={day?.date} recent={recentRows} recentNextCursor={recent.nextCursor} attendeeExportHref={null} capacity={event.capacity} walkIns={event.eventGroupId && allowsWalkIns(event) && event.stationCanAdmitWalkIns ? { canOverride: event.stationCanOverrideCapacity } : null} standaloneWalkIns={takesStandaloneWalkIns(event) && event.stationCanAdmitWalkIns ? { canOverride: event.stationCanOverrideCapacity, questions: await loadDoorQuestions(event.id) } : null} stationCanOverride={event.stationCanOverrideCapacity} sharedBadgeDesign={sharedBadgeDesign} /></StationFrame>;
}

/** The kiosk has no site chrome (components/chrome/OrganiserChrome.tsx), so the page brings its own gutter. */
function StationFrame({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto w-full max-w-[1160px] px-4 py-6 sm:px-6 sm:py-8">{children}</div>;
}
