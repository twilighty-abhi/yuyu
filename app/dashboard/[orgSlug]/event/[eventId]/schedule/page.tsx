import { notFound } from "next/navigation";
import { EventProgramScheduleManager } from "@/components/event/EventProgramScheduleManager";
import { EventManageHeader } from "@/components/dashboard/EventManageHeader";
import { SectionHeading } from "@/components/ui/display";
import { prisma } from "@/lib/db";
import { canAccessEvent, canViewEventDashboard } from "@/lib/eventAccess";
import { EventPermission } from "@prisma/client";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { conflictingTrackSessionIds } from "@/lib/eventProgram";
import { canPublishEvents, requireOrgDashboardAccess } from "@/lib/permissions";
import type { Metadata } from "next";
import { HelpLink } from "@/components/help/HelpLink";
import { NowScreenSettings } from "@/components/nowScreen/NowScreenSettings";
import { loadSessionStarCounts } from "@/lib/core/agenda";
import { AgendaSettings } from "@/components/agenda/AgendaSettings";
import { UnscheduledProposalsTray } from "@/components/event/UnscheduledProposalsTray";
import { loadUnscheduledProposals } from "@/lib/core/proposalDecisions";
import { speakerCallOrganiser } from "@/lib/core/speakerCalls";

export const metadata: Metadata = { title: "Manage event schedule", robots: { index: false, follow: false } };

export default async function EventScheduleManagePage({ params }: { params: Promise<{ orgSlug: string; eventId: string }> }) {
  const { orgSlug, eventId } = await params;
  const access = await requireOrgDashboardAccess(orgSlug);
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId: access.organisation.id }, include: { page: { select: { accentColor: true, agendaEnabled: true } }, nowScreen: { select: { notice: true, displayTokenCreatedAt: true } }, scheduleTracks: { orderBy: { sortOrder: "asc" } }, sessions: { include: { speakers: { include: { speaker: { select: { id: true, name: true } } } } }, orderBy: [{ startDateTime: "asc" }, { sortOrder: "asc" }] }, speakers: { select: { id: true, name: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] } } });
  if (!event) notFound();
  if (!access.membership && !(await canViewEventDashboard({ userId: access.userId, organisationId: access.organisation.id, eventId: event.id }))) notFound();
  if (!(await canAccessEvent({ userId: access.userId, organisationId: access.organisation.id, eventId: event.id, permission: EventPermission.PUBLISH_AND_SCHEDULE }))) notFound();
  const conflictIds = conflictingTrackSessionIds(event.sessions);
  // Personal agendas (docs/FEATURES.md, "Personal agenda"): how many guests starred each session, counts only.
  const starCounts = await loadSessionStarCounts(event.id);
  // The Unscheduled tray (docs/SPEAKER_CALL.md): accepted proposals, shown to call organisers (`events.manage`) of an event with a call.
  const hasCall = Boolean(await prisma.speakerCall.findUnique({ where: { eventId: event.id }, select: { id: true } }));
  const trayProposals = hasCall && (await speakerCallOrganiser(access.userId, { organisationSlug: access.organisation.slug, eventId: event.id })) ? await loadUnscheduledProposals(event.id) : null;
  const sessions = effectiveEventProgram(event.sessions).map((session) => ({ id: session.id, trackId: session.trackId, title: session.title, descriptionHtml: session.descriptionHtml, startDateTime: session.startDateTime.toISOString(), endDateTime: session.endDateTime.toISOString(), effectiveStartDateTime: session.effectiveStartDateTime.toISOString(), effectiveEndDateTime: session.effectiveEndDateTime.toISOString(), type: session.type, visibility: session.visibility, sortOrder: session.sortOrder, delayMinutes: session.delayMinutes, cumulativeDelayMinutes: session.cumulativeDelayMinutes, speakerIds: session.speakers.map((speaker) => speaker.speakerId), speakerNames: session.speakers.map((speaker) => speaker.speaker.name), hasConflict: conflictIds.has(session.id), starredCount: starCounts.get(session.id) ?? 0 }));
  return (
    <div className="flex flex-col gap-6">
      <EventManageHeader
        back={{ href: `/dashboard/${access.organisation.slug}/event/${event.id}`, label: "Back to event" }}
        event={{ title: event.title, status: event.status, privacyType: event.privacyType, startDateTime: event.startDateTime, endDateTime: event.endDateTime, timezone: event.timezone, checkInDayStartMinute: event.checkInDayStartMinute, accentColor: event.page?.accentColor }}
      />
      <SectionHeading as="h2" title="Programme schedule" description="Plan parallel tracks and manage live timing changes independently." action={<HelpLink article="event-page/programme" />} />
      {trayProposals ? (
        <UnscheduledProposalsTray
          organisationSlug={access.organisation.slug}
          eventId={event.id}
          timeZone={event.timezone}
          eventStart={event.startDateTime.toISOString()}
          tracks={event.scheduleTracks.map((track) => ({ id: track.id, name: track.name }))}
          proposals={trayProposals.map((proposal) => ({ id: proposal.id, title: proposal.title, status: proposal.status === "CONFIRMED" ? "CONFIRMED" : "ACCEPTED", formatName: proposal.formatName, durationMinutes: proposal.durationMinutes, speakerNames: proposal.speakerNames }))}
        />
      ) : null}
      <EventProgramScheduleManager organisationSlug={access.organisation.slug} eventId={event.id} eventStart={event.startDateTime.toISOString()} timeZone={event.timezone} tracks={event.scheduleTracks} sessions={sessions} speakers={event.speakers} />
      <AgendaSettings organisationSlug={access.organisation.slug} eventId={event.id} enabled={event.page?.agendaEnabled ?? false} />
      <NowScreenSettings
        organisationSlug={access.organisation.slug}
        eventId={event.id}
        screenPath={`/${access.organisation.slug}/${event.slug}/now`}
        trackNames={event.scheduleTracks.map((track) => track.name)}
        notice={event.nowScreen?.notice ?? ""}
        eventPagePublic={event.privacyType !== "INVITE_ONLY"}
        canManageLink={canPublishEvents(access.membership ?? null)}
        linkCreatedAt={event.nowScreen?.displayTokenCreatedAt?.toISOString() ?? null}
        timeZone={event.timezone}
      />
    </div>
  );
}
