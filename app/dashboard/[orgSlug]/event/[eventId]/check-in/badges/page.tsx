import { notFound } from "next/navigation";
import { EventPermission } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireOrgDashboardAccess } from "@/lib/permissions";
import { canAccessEvent } from "@/lib/eventAccess";
import { EventManageHeader } from "@/components/dashboard/EventManageHeader";
import { BulkBadgePrintClient } from "@/components/checkin/badge-print/BulkBadgePrintClient";
import { loadSharedBadgeDesign } from "@/lib/core/badgeDesigns";
import { findBadgeCandidates, listBadgePrintRuns } from "@/lib/core/badgePrints";
import { BADGE_PRINT_PREVIEW_ROWS, parseBadgePrintSearchParams } from "@/lib/badgePrint";
import { formatDayTime } from "@/lib/format/datetime";

type Props = {
  params: Promise<{ orgSlug: string; eventId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export const metadata = { title: "Print badges", robots: { index: false, follow: false } };

/** Teams offered in the Team filter; larger events can still sort by team. */
const TEAM_OPTIONS = 500;

/**
 * Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"). The check-in
 * layout already requires OWNER/ADMIN or the event's CHECK_IN grant; the page
 * checks again, as the desk does. It lists names, teams and states, never a QR value: the
 * badges' QR values reach the browser only through a print run's batches
 * (lib/core/badgePrints.ts).
 */
export default async function BadgePrintPage({ params, searchParams }: Props) {
  const { orgSlug, eventId } = await params;
  const view = parseBadgePrintSearchParams(await searchParams);
  const access = await requireOrgDashboardAccess(orgSlug);
  const { organisation } = access;

  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId: organisation.id },
    include: { page: { select: { accentColor: true } } },
  });
  if (!event) notFound();
  // Owners and admins, or the event's CHECK_IN grant (canAccessEvent covers both).
  if (!(await canAccessEvent({ userId: access.userId, organisationId: organisation.id, eventId: event.id, permission: EventPermission.CHECK_IN }))) notFound();

  const teamEvent = event.registrationMode === "TEAM";
  const [organisationBrand, runs, sharedBadgeDesign, registrationForm, lists, teams] = await Promise.all([
    prisma.organisation.findUnique({ where: { id: organisation.id }, select: { logoUrl: true } }),
    listBadgePrintRuns(event.id, access.userId),
    loadSharedBadgeDesign(event, organisation.name),
    prisma.eventRegistrationForm.findUnique({
      where: { eventId: event.id },
      select: { fields: { select: { key: true, label: true }, orderBy: { sortOrder: "asc" } } },
    }),
    prisma.checkInList.findMany({ where: { eventId: event.id }, orderBy: [{ archived: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, name: true, archived: true } }),
    teamEvent
      ? prisma.team.findMany({ where: { eventId: event.id }, orderBy: [{ name: "asc" }, { id: "asc" }], take: TEAM_OPTIONS, select: { id: true, name: true } })
      : Promise.resolve([]),
  ]);

  // A team or list from another event (an edited link) matches no one; show it as no filter.
  const filter = {
    ...view.filter,
    teamId: view.filter.teamId && teams.some((team) => team.id === view.filter.teamId) ? view.filter.teamId : null,
    list: view.filter.list && lists.some((list) => list.id === view.filter.list?.id) ? view.filter.list : null,
  };
  const shown = await findBadgeCandidates(event.id, filter, view.sort);
  const deskPath = `/dashboard/${organisation.slug}/event/${event.id}/check-in`;

  return (
    <div className="flex flex-col gap-6">
      <EventManageHeader
        back={{ href: deskPath, label: "Back to check-in" }}
        event={{ title: event.title, status: event.status, privacyType: event.privacyType, startDateTime: event.startDateTime, endDateTime: event.endDateTime, timezone: event.timezone, checkInDayStartMinute: event.checkInDayStartMinute, accentColor: event.page?.accentColor }}
      />
      <BulkBadgePrintClient
        organisationSlug={organisation.slug}
        organisationName={organisation.name}
        organisationLogoUrl={organisationBrand?.logoUrl ?? null}
        eventId={event.id}
        eventTitle={event.title}
        teamEvent={teamEvent}
        dailyCheckIn={event.dailyCheckIn}
        registrationFields={registrationForm?.fields ?? []}
        sharedBadgeDesign={sharedBadgeDesign}
        view={{ filter, sort: view.sort }}
        teams={teams}
        lists={lists}
        total={shown.length}
        preview={shown.slice(0, BADGE_PRINT_PREVIEW_ROWS).map((row) => ({
          rsvpId: row.rsvpId,
          displayName: row.displayName,
          teamName: row.teamName,
          status: row.status,
          isCrew: row.isCrew,
          checkedIn: row.checkedIn,
          lastPrinted: row.lastPrintedAt ? formatDayTime(row.lastPrintedAt, event.timezone) : null,
        }))}
        runs={runs.map((run) => ({
          id: run.id,
          when: formatDayTime(run.createdAt, event.timezone),
          badgeCount: run.badgeCount,
          layout: run.layout,
          sort: run.sort,
          printedBy: run.printedBy,
          mine: run.mine,
          open: run.open,
        }))}
      />
    </div>
  );
}
