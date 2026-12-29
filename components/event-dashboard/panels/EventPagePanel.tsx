import Link from "next/link";
import { prisma } from "@/lib/db";
import { Callout } from "@/components/ui/display";
import { toEventClientDto } from "@/lib/eventDto";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadRegistrationFields } from "@/lib/eventDashboard/data";
import { loadRegistrationLock } from "@/lib/eventDashboard/teams";
import { formatDayShort, formatTime } from "@/lib/format/datetime";
import { EditEventForm } from "@/components/event/EditEventForm";
import { EventWebsiteManager, type EventPagePreviewData } from "@/components/event/EventWebsiteManager";
import { EventRegistrationFormEditor } from "@/components/registration/EventRegistrationFormEditor";
import { ProgrammeCard } from "../event-page/ProgrammeCard";
import { SpeakerCallCard } from "../event-page/SpeakerCallCard";
import { callPhase } from "@/lib/speakerCall";
import { htmlExcerpt, programmeCounts, programmeSummary } from "../event-page/summary";
import { SubTabs } from "../SubTabs";
import { NoPermission } from "./shared";
import { shareDateLine, shareKitAvailability } from "@/lib/shareKitData";
import { shareKitBackground } from "@/lib/shareKits";
import { takesOnlineRegistration, takesStandaloneWalkIns } from "@/lib/walkInRules";
import type { ShareKitContext } from "../event-page/ShareKits";
import { SponsorPortalPanel } from "../sponsors/SponsorPortalPanel";
import { SpeakerPortalPanel } from "../speakers/SpeakerPortalPanel";

export async function EventPagePanel({ ctx }: { ctx: EventDashboardContext }) {
  const { event, permissions, organisation, now } = ctx;
  const [fields, registrations, crewShown, speakerCall] = await Promise.all([
    loadRegistrationFields(event.id),
    permissions.canEditEventDetails ? loadRegistrationLock(event.id) : Promise.resolve(undefined),
    // For the Crew section note only (docs/CREW.md): how many profiles the page would show.
    permissions.canEditPageContent ? prisma.eventCrewMember.count({ where: { eventId: event.id, showOnPage: true } }) : Promise.resolve(0),
    // Call for speakers (docs/SPEAKER_CALL.md): owners and admins run it.
    permissions.isAdmin
      ? prisma.speakerCall.findUnique({ where: { eventId: event.id }, select: { status: true, opensAt: true, closesAt: true, _count: { select: { proposals: { where: { status: "SUBMITTED" } } } } } })
      : Promise.resolve(null),
  ]);
  const website = {
    page: event.page,
    highlights: event.highlights.map((x) => ({ id: x.id, title: x.title, description: x.description, visibility: x.visibility, values: { icon: x.icon, sortOrder: x.sortOrder } })),
    speakers: event.speakers.map((x) => ({ id: x.id, title: x.name, description: x.bioHtml, visibility: x.visibility, values: { headline: x.headline, organisation: x.organisation, photoUrl: x.photoUrl, websiteUrl: x.websiteUrl, linkedinUrl: x.linkedinUrl, xUrl: x.xUrl, sortOrder: x.sortOrder } })),
    sponsors: event.sponsors.map((x) => ({ id: x.id, title: x.name, description: x.description, visibility: x.visibility, values: { logoUrl: x.logoUrl, websiteUrl: x.websiteUrl, tier: x.tier, sortOrder: x.sortOrder } })),
    resources: event.resources.map((x) => ({ id: x.id, title: x.title, description: x.description, visibility: x.visibility, values: { externalUrl: x.externalUrl, sortOrder: x.sortOrder } })),
    faqs: event.faqs.map((x) => ({ id: x.id, title: x.question, description: x.answerHtml, visibility: x.visibility, values: { sortOrder: x.sortOrder } })),
  };
  const dto = toEventClientDto(event);
  const scheduleHref = permissions.canManageSchedule ? `/dashboard/${organisation.slug}/event/${event.id}/schedule` : null;
  const counts = programmeCounts(event.sessions, event.speakers.length);
  const publishedSessions = event.sessions
    .filter((session) => session.visibility === "PUBLISHED")
    .sort((a, b) => a.startDateTime.getTime() - b.startDateTime.getTime() || a.sortOrder - b.sortOrder);
  const sessionLines = publishedSessions.slice(0, 3).map((session) => ({ lead: formatTime(session.startDateTime, event.timezone), text: session.title }));
  if (publishedSessions.length > 3) sessionLines.push({ lead: "", text: `+${publishedSessions.length - 3} more` });
  const preview: EventPagePreviewData = {
    title: event.title,
    dateLine: `${formatDayShort(event.startDateTime, event.timezone, now)} · ${formatTime(event.startDateTime, event.timezone)}`,
    privacyType: event.privacyType,
    location: event.isOnline ? "" : event.location,
    isOnline: event.isOnline,
    aboutExcerpt: htmlExcerpt(event.page?.aboutHtml ?? ""),
    sessionCount: counts.sessionCount,
    sessionLines,
    scheduleHref,
    crewShown,
  };
  // Share kits (docs/FEATURES.md, "Share kits"): each speaker's first published session goes in their post text.
  const speakerSessions: Record<string, string> = {};
  for (const session of publishedSessions) {
    for (const link of session.speakers) speakerSessions[link.speakerId] ??= session.title;
  }
  const availability = shareKitAvailability({ status: event.status, privacyType: event.privacyType, page: event.page });
  const shareKit: ShareKitContext = {
    enabled: event.page?.shareKitsEnabled ?? false,
    background: shareKitBackground(event.page?.shareKitBackground),
    unavailableReason: availability.available ? null : availability.reason,
    origin: ctx.origin,
    orgSlug: organisation.slug,
    eventSlug: event.slug,
    eventTitle: event.title,
    dateLine: shareDateLine(event.startDateTime, event.endDateTime, event.timezone),
    hasCover: Boolean(event.coverImageUrl),
    speakerSessions,
    takesRegistration: takesOnlineRegistration(event),
  };
  const programmeCard = <ProgrammeCard summary={programmeSummary(counts)} scheduleHref={scheduleHref} />;
  const programme = permissions.isAdmin ? (
    <div className="flex flex-col gap-4">
      {programmeCard}
      <SpeakerCallCard href={`/dashboard/${organisation.slug}/event/${event.id}/speaker-call`} reviewHref={`/dashboard/${organisation.slug}/event/${event.id}/proposals`} phase={speakerCall ? callPhase(speakerCall, now) : null} submitted={speakerCall?._count.proposals ?? 0} />
    </div>
  ) : (
    programmeCard
  );
  return (
    <SubTabs
      label="Event page sections"
      items={[
        {
          value: "details",
          label: "Details",
          content: permissions.canEditEventDetails ? <EditEventForm organisationSlug={organisation.slug} event={dto} page={website.page} registrations={registrations} canPublish={permissions.canPublish} /> : <NoPermission>You do not have permission to edit event details.</NoPermission>,
        },
        {
          value: "page",
          label: "Page & programme",
          content: permissions.canEditPageContent ? (
            <EventWebsiteManager organisationSlug={organisation.slug} eventId={event.id} eventSlug={event.slug} {...website} preview={preview} programme={programme} canEditDetails={permissions.canEditEventDetails} shareKit={shareKit} />
          ) : (
            <div className="flex flex-col gap-5">
              {programme}
              <NoPermission>You do not have permission to edit the event page.</NoPermission>
            </div>
          ),
        },
        {
          // Speaker portal (docs/SPEAKER_PORTAL.md): MANAGE_SPEAKERS.
          value: "speakers",
          label: "Speakers",
          content: <SpeakerPortalPanel ctx={ctx} />,
        },
        {
          // Sponsor portal (docs/SPONSOR_PORTAL.md): MANAGE_SPONSORS.
          value: "sponsors",
          label: "Sponsors",
          content: <SponsorPortalPanel ctx={ctx} />,
        },
        {
          value: "registration",
          label: "Registration form",
          content: event.eventGroupId ? (
            // Grouped events have no questions of their own (docs/EVENT_GROUPS.md).
            <Callout tone="info" title="Questions for this event are set on its event group">
              {permissions.canEditRegistrationForm ? (
                <Link href={`/dashboard/${organisation.slug}/groups/${event.eventGroupId}`} className="font-semibold underline underline-offset-4">
                  Edit the group&apos;s questions
                </Link>
              ) : (
                "People answer them once when they register through the group."
              )}
            </Callout>
          ) : permissions.canEditRegistrationForm ? (
            <EventRegistrationFormEditor organisationSlug={organisation.slug} eventId={event.id} fields={fields} walkIns={takesStandaloneWalkIns(event)} />
          ) : (
            <NoPermission>Only owners, admins and roles that manage every event can change the registration form.</NoPermission>
          ),
        },
      ]}
    />
  );
}
