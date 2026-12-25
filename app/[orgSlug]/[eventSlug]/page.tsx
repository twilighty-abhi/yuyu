import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { ContentVisibility, EventPageSectionType, EventPrivacyType, RegistrationMode, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  isEventPublished,
  shouldIndexPublicEvent,
} from "@/lib/eventVisibility";
import { resolvePublicEventAccess } from "@/lib/publicEventAccess";
import { countConfirmedForEvent } from "@/lib/rsvpCapacity";
import { EventWebsiteShell } from "@/components/event/EventWebsiteShell";
import { PageVisitBeacon } from "@/components/analytics/PageVisitBeacon";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { plainTextToSafeHtml, sanitizeRichText } from "@/lib/richText";
import { isRegistrationClosed } from "@/lib/registrationCutoff";
import { toFieldDefinition } from "@/lib/registrationFields";
import { publicTeamRegistrationConfig } from "@/lib/publicTeamConfig";
import { isProjectGalleryVisible } from "@/lib/core/judging";
import { listPublicCrew } from "@/lib/core/crew";
import { projectGalleryPath, resultsPath } from "@/lib/submissionToken";
import { normalizeSections } from "@/components/event-dashboard/event-page/summary";
import { groupPagePath } from "@/lib/passPaths";
import { addToCalendarLinks, publicEventLocation } from "@/lib/calendarLinks";
import { eventCalendarPath, programmeFeedPath } from "@/lib/calendarPaths";
import { getRequestOrigin } from "@/lib/publicUrl";

type Props = { params: Promise<{ orgSlug: string; eventSlug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { orgSlug, eventSlug } = await params;
  const org = await prisma.organisation.findUnique({
    where: { slug: orgSlug },
  });
  const event = org
    ? await prisma.event.findUnique({
        where: {
          organisationId_slug: { organisationId: org.id, slug: eventSlug },
        },
      })
    : null;
  const page = event
    ? await prisma.eventPage.findUnique({
        where: { eventId: event.id },
        select: { isPublished: true },
      })
    : null;
  if (
    !event ||
    !page?.isPublished ||
    !isEventPublished(event.status) ||
    event.privacyType === EventPrivacyType.INVITE_ONLY
  )
    return { title: "Event", robots: { index: false, follow: false } };
  const description = event.description.slice(0, 160) || event.title;
  return {
    title: event.title,
    description,
    alternates: { canonical: `/${org!.slug}/${event.slug}` },
    robots: shouldIndexPublicEvent(event.status, event.privacyType, event.listedPublicly)
      ? undefined
      : { index: false, follow: false },
    openGraph: {
      title: event.title,
      description,
      type: "website",
      images: event.coverImageUrl ? [{ url: event.coverImageUrl }] : undefined,
    },
  };
}

export default async function EventPage({ params }: Props) {
  const { orgSlug, eventSlug } = await params;
  const org = await prisma.organisation.findUnique({
    where: { slug: orgSlug },
  });
  if (!org) notFound();
  const event = await prisma.event.findUnique({
    where: { organisationId_slug: { organisationId: org.id, slug: eventSlug } },
  });
  if (!event) notFound();
  const release = await prisma.eventPage.findUnique({
    where: { eventId: event.id },
    select: { isPublished: true },
  });
  const access = await resolvePublicEventAccess({
    organisationId: org.id,
    eventId: event.id,
    status: event.status,
    privacyType: event.privacyType,
    websiteReleased: release?.isPublished ?? false,
  });
  if (!access.allowed) notFound();
  const preview = access.preview;
  // Preview grants access to an unreleased event page, but it still mirrors the
  // public content surface: drafts must never be rendered as published content.
  const published = { visibility: ContentVisibility.PUBLISHED };
  const [
    page,
    highlights,
    sessions,
    speakers,
    sponsors,
    faqs,
    resources,
    form,
    confirmed,
  ] = await Promise.all([
    prisma.eventPage.findUnique({
      where: { eventId: event.id },
      include: { sections: { orderBy: { sortOrder: "asc" } } },
    }),
    prisma.eventHighlight.findMany({
      where: { eventId: event.id, ...published },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.eventSession.findMany({
      where: { eventId: event.id, ...published },
      include: {
        track: true,
        speakers: {
          where: { speaker: { visibility: ContentVisibility.PUBLISHED } },
          include: { speaker: true },
        },
      },
      orderBy: [{ startDateTime: "asc" }, { sortOrder: "asc" }],
    }),
    prisma.eventSpeaker.findMany({
      where: { eventId: event.id, ...published },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.eventSponsor.findMany({
      where: { eventId: event.id, ...published },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.eventFaq.findMany({
      where: { eventId: event.id, ...published },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.eventResource.findMany({
      where: { eventId: event.id, ...published, externalUrl: { not: null } },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.eventRegistrationForm.findUnique({
      where: { eventId: event.id },
      include: { fields: { orderBy: { sortOrder: "asc" } } },
    }),
    countConfirmedForEvent(event.id, event.registrationMode),
  ]);
  // Crew (docs/CREW.md): load the cards only when the saved CREW section is on
  // (pages without saved sections keep it off), and count crew tickets as
  // "going" only where the count is shown and the wording is per person.
  const crewSectionOn = page?.sections.some((section) => section.type === EventPageSectionType.CREW && section.isVisible) ?? false;
  // A grouped event registers only through its group (docs/EVENT_GROUPS.md):
  // point to the group page, but only once that page is published, so a
  // hidden group is never revealed.
  const group =
    event.eventGroupId && event.status === "PUBLISHED" && event.endDateTime > new Date()
      ? await prisma.eventGroup.findFirst({
          where: { id: event.eventGroupId, organisationId: org.id, isPublished: true },
          select: { title: true, slug: true },
        })
      : null;
  const [crew, crewCount] = await Promise.all([
    crewSectionOn ? listPublicCrew(event.id) : Promise.resolve([]),
    event.showRegistrationCount && event.registrationMode !== RegistrationMode.TEAM
      ? prisma.rSVP.count({ where: { eventId: event.id, isCrew: true, status: RsvpStatus.CONFIRMED } })
      : Promise.resolve(null),
  ]);
  // Page visits (docs/FEATURES.md): live pages only, never an organiser's own preview.
  const countVisit = !preview && event.status === "PUBLISHED" && release?.isPublished === true;
  // Add to calendar and the programme feed (docs/FEATURES.md, "Calendar
  // feeds"): live, upcoming events only. The programme feed is public, so an
  // invite-only event never offers it.
  const origin = await getRequestOrigin();
  const live = event.status === "PUBLISHED" && release?.isPublished === true && event.endDateTime > new Date();
  const calendarLinks = live
    ? addToCalendarLinks(
        {
          title: event.title,
          startDateTime: event.startDateTime,
          endDateTime: event.endDateTime,
          timezone: event.timezone,
          location: publicEventLocation(event),
          details: `${origin}/${org.slug}/${event.slug}`,
        },
        eventCalendarPath(org.slug, event.slug),
      )
    : null;
  const programmeFeedUrl =
    event.status === "PUBLISHED" && release?.isPublished === true && event.privacyType !== EventPrivacyType.INVITE_ONLY && sessions.length > 0
      ? `${origin}${programmeFeedPath(org.slug, event.slug)}`
      : null;
  return (
    <>
      {countVisit ? <PageVisitBeacon eventId={event.id} orgSlug={org.slug} eventSlug={event.slug} /> : null}
      <EventWebsiteShell
        orgSlug={org.slug}
        organisation={{ name: org.name, logoUrl: org.logoUrl }}
        preview={preview}
        event={{
          slug: event.slug,
          title: event.title,
          coverImageUrl: event.coverImageUrl,
          location: event.location,
          isOnline: event.isOnline,
          status: event.status,
          start: event.startDateTime.toISOString(),
          end: event.endDateTime.toISOString(),
          timezone: event.timezone,
          capacity: event.capacity,
        }}
        page={{
          tagline: page?.tagline ?? "",
          logoUrl: page?.logoUrl ?? null,
          accentColor: page?.accentColor ?? null,
          aboutHtml: page?.aboutHtml
            ? sanitizeRichText(page.aboutHtml)
            : plainTextToSafeHtml(event.description),
          // The same rule as Event page → Sections in the dashboard: a section
          // with no saved row (a new event has none) is on, except Crew.
          sections: normalizeSections(page?.sections),
        }}
        highlights={highlights}
        sessions={effectiveEventProgram(sessions).map((session) => ({
          id: session.id,
          slug: session.slug,
          title: session.title,
          start: session.effectiveStartDateTime.toISOString(),
          end: session.effectiveEndDateTime.toISOString(),
          type: session.type,
          trackId: session.trackId,
          trackName: session.track.name,
          trackSortOrder: session.track.sortOrder,
          speakers: session.speakers.map((speaker) => ({
            slug: speaker.speaker.slug,
            name: speaker.speaker.name,
          })),
        }))}
        speakers={speakers}
        sponsors={sponsors}
        venue={
          event.location || event.mapLinkUrl
            ? { location: event.location, mapLinkUrl: event.mapLinkUrl }
            : null
        }
        faqs={faqs.map((faq) => ({
          ...faq,
          answerHtml: sanitizeRichText(faq.answerHtml),
        }))}
        resources={resources.map((resource) => ({
          id: resource.id,
          title: resource.title,
          description: resource.description,
          href: resource.externalUrl!,
        }))}
        crew={crew}
        registrationFields={(form?.fields ?? []).map(toFieldDefinition)}
        confirmedCount={event.showRegistrationCount ? confirmed : null}
        crewCount={crewCount}
        registrationOpen={
          event.status === "PUBLISHED" &&
          event.endDateTime > new Date() &&
          // Events in an event group register only through the group (docs/EVENT_GROUPS.md).
          !event.eventGroupId &&
          !isRegistrationClosed(event)
        }
        registrationFull={event.capacity != null && confirmed >= event.capacity}
        groupEntry={
          group
            ? { title: group.title, href: groupPagePath(org.slug, group.slug), walkInOnly: event.entryMode === "WALK_IN" }
            : null
        }
        approvalRequired={event.privacyType === EventPrivacyType.APPROVAL_REQUIRED}
        team={publicTeamRegistrationConfig(event)}
        funnelEventId={countVisit ? event.id : null}
        maxChildren={event.allowChildren && event.registrationMode === "INDIVIDUAL" && !event.eventGroupId ? event.maxChildrenPerRegistration : null}
        calendarLinks={calendarLinks}
        programmeFeedUrl={programmeFeedUrl}
        judging={{
          resultsHref: event.submissionsEnabled && event.resultsPublishedAt ? resultsPath(org.slug, event.slug) : null,
          projectsHref: isProjectGalleryVisible(event) ? projectGalleryPath(org.slug, event.slug) : null,
        }}
      />
    </>
  );
}
