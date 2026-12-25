import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { CHECK_IN_STATION_COOKIE, hasValidCheckInStationProof, isStationExpired } from "@/lib/checkInStation";
import { EventCheckInClient } from "@/components/checkin/EventCheckInClient";
import { CheckInStationUnlock } from "@/components/checkin/CheckInStationUnlock";
import { listRecentCheckIns } from "@/lib/checkInRecent";
import { loadCheckInStats, stationCheckInDay } from "@/lib/checkInDayState";
import type { Metadata } from "next";
import { allowsWalkIns, takesStandaloneWalkIns } from "@/lib/walkInRules";
import { loadDoorQuestions } from "@/lib/core/standaloneWalkIns";
import { maskRecentRowsForStation } from "@/lib/stationPrivacy";
import { loadSharedBadgeDesign } from "@/lib/core/badgeDesigns";

export const metadata: Metadata = { title: "Venue check-in", robots: { index: false, follow: false }, referrer: "no-referrer" };

type Props = { params: Promise<{ orgSlug: string; eventSlug: string }> };

export default async function VenueCheckInStationPage({ params }: Props) {
  const { orgSlug, eventSlug } = await params;
  const event = await prisma.event.findFirst({ where: { slug: eventSlug, organisation: { slug: orgSlug } }, include: { organisation: { select: { slug: true, name: true, logoUrl: true } } } });
  // A disabled/missing station, one switched off automatically 7 days after
  // the event ended, or one on an event that isn't published (draft, offline,
  // cancelled) deliberately looks identical to an unknown URL.
  if (!event?.checkInStationPinHash || event.status !== "PUBLISHED" || isStationExpired(event)) notFound();
  const proof = (await cookies()).get(CHECK_IN_STATION_COOKIE)?.value;
  if (!hasValidCheckInStationProof(proof, event.id, event.checkInStationSecretVersion)) return <StationFrame><CheckInStationUnlock organisationSlug={orgSlug} eventSlug={eventSlug} /></StationFrame>;
  // Per-day check-in: the station always works on today (docs/DAILY_CHECK_IN.md).
  const day = stationCheckInDay(event);
  // The station prints with the event's shared badge design but cannot change it.
  const [stats, recent, form, sharedBadgeDesign] = await Promise.all([
    loadCheckInStats(event, day),
    listRecentCheckIns(event.id, null, day?.date ?? null),
    prisma.eventRegistrationForm.findUnique({ where: { eventId: event.id }, select: { fields: { select: { key: true, label: true }, orderBy: { sortOrder: "asc" } } } }),
    loadSharedBadgeDesign(event, event.organisation.name),
  ]);
  return <StationFrame><EventCheckInClient stationMode eventSlug={event.slug} organisationSlug={event.organisation.slug} organisationName={event.organisation.name} organisationLogoUrl={event.organisation.logoUrl} eventId={event.id} eventTitle={event.title} registrationFields={form?.fields ?? []} teamEvent={event.registrationMode === "TEAM"} stats={{ confirmed: stats.confirmed, checkedIn: stats.checkedIn, ...(day ? { checkedInAnyDay: stats.checkedInAnyDay } : {}) }} checkInDay={day} todayCheckInDate={day?.date} recent={maskRecentRowsForStation(recent.rows)} recentNextCursor={recent.nextCursor} attendeeExportHref={null} capacity={event.capacity} walkIns={event.eventGroupId && allowsWalkIns(event) && event.stationCanAdmitWalkIns ? { canOverride: event.stationCanOverrideCapacity } : null} standaloneWalkIns={takesStandaloneWalkIns(event) && event.stationCanAdmitWalkIns ? { canOverride: event.stationCanOverrideCapacity, questions: await loadDoorQuestions(event.id) } : null} stationCanOverride={event.stationCanOverrideCapacity} sharedBadgeDesign={sharedBadgeDesign} /></StationFrame>;
}

/** The kiosk has no site chrome (components/chrome/OrganiserChrome.tsx), so the page brings its own gutter. */
function StationFrame({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto w-full max-w-[1160px] px-4 py-6 sm:px-6 sm:py-8">{children}</div>;
}
