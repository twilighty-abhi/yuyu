import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowRight, ArrowUpRight, FileDown } from "lucide-react";
import { ContentVisibility } from "@prisma/client";
import { prisma } from "@/lib/db";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { resolvePublicEventAccess } from "@/lib/publicEventAccess";
import { PageVisitBeacon } from "@/components/analytics/PageVisitBeacon";
import { sanitizeRichText } from "@/lib/richText";
import { accentStyle } from "@/lib/theme/accent";
import { formatDayShort, formatTime, formatTimeRange } from "@/lib/format/datetime";
import { Breadcrumb } from "@/components/event/Breadcrumb";
import { Avatar, Chip } from "@/components/ui/display";
import type { Metadata } from "next";
import { JsonLd } from "@/components/seo/JsonLd";
import { shouldIndexPublicEvent } from "@/lib/eventVisibility";
import { getRequestOrigin } from "@/lib/publicUrl";
import { eventPageEmitsStructuredData, sessionJsonLd } from "@/lib/structuredData";
import { richTextSummarySource } from "@/lib/structuredDataPages";
import { AgendaError, ProgrammeAgendaProvider, SessionStar } from "@/components/agenda/ProgrammeAgenda";
import { programmeAgendaState } from "@/lib/agendaPage";
import { sessionResourcePath } from "@/lib/core/speakerSlidesPublic";
import { safeHttpUrl } from "@/lib/safeHttpUrl";
import { formatFileSize } from "@/lib/sponsorPortal";

export const metadata: Metadata = { title: "Event session" };

export default async function SessionPage({ params }: { params: Promise<{ orgSlug: string; eventSlug: string; sessionSlug: string }> }) {
  const { orgSlug, eventSlug, sessionSlug } = await params;
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug } });
  if (!org) notFound();
  const event = await prisma.event.findUnique({ where: { organisationId_slug: { organisationId: org.id, slug: eventSlug } }, include: { page: { select: { isPublished: true, accentColor: true, agendaEnabled: true } } } });
  if (!event) notFound();
  const access = await resolvePublicEventAccess({ organisationId: org.id, eventId: event.id, status: event.status, privacyType: event.privacyType, websiteReleased: event.page?.isPublished ?? false });
  if (!access.allowed) notFound();
  const [session, programme] = await Promise.all([
    prisma.eventSession.findFirst({ where: { eventId: event.id, slug: sessionSlug, visibility: ContentVisibility.PUBLISHED }, include: { track: true, speakers: { include: { speaker: { select: { id: true, slug: true, name: true, photoUrl: true, headline: true, organisation: true, visibility: true } } }, orderBy: { sortOrder: "asc" } }, resources: { where: { visibility: ContentVisibility.PUBLISHED }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }], select: { id: true, title: true, description: true, externalUrl: true, assetKey: true, speakerId: true, fileName: true, fileSize: true } } } }),
    prisma.eventSession.findMany({ where: { eventId: event.id, visibility: ContentVisibility.PUBLISHED }, select: { id: true, slug: true, title: true, trackId: true, track: { select: { name: true } }, startDateTime: true, endDateTime: true, sortOrder: true, delayMinutes: true, speakers: { where: { speaker: { visibility: ContentVisibility.PUBLISHED } }, select: { speaker: { select: { name: true } } }, orderBy: { sortOrder: "asc" } } } }),
  ]);
  if (!session) notFound();
  const effectiveProgramme = effectiveEventProgram(programme);
  const effective = effectiveProgramme.find((item) => item.id === session.id);
  if (!effective) notFound();

  const speakers = session.speakers.filter((item) => item.speaker.visibility === ContentVisibility.PUBLISHED).map((item) => item.speaker);
  // Session resources: slides a speaker sent through the speaker portal once an
  // organiser shows them (downloaded through the slides route, docs/SPEAKER_PORTAL.md),
  // and any web link. Nothing else is linked.
  type SessionResourceLink = { id: string; title: string; description: string; href: string; detail: string | null; download: boolean };
  const resources = session.resources.flatMap((resource): SessionResourceLink[] => {
    if (resource.speakerId && resource.assetKey && resource.fileName) {
      return [{ id: resource.id, title: resource.title, description: resource.description, href: sessionResourcePath(resource.id), detail: resource.fileSize ? `PDF · ${formatFileSize(resource.fileSize)}` : "PDF", download: true }];
    }
    const href = safeHttpUrl(resource.externalUrl);
    return href ? [{ id: resource.id, title: resource.title, description: resource.description, href, detail: null, download: false }] : [];
  });
  // Navigation helpers from the published programme: the next session on this track and others starting at the same time.
  const nextOnTrack = effectiveProgramme.filter((item) => item.trackId === session.trackId && item.effectiveStartDateTime > effective.effectiveStartDateTime)[0];
  const alsoNow = effectiveProgramme.filter((item) => item.id !== session.id && item.trackId !== session.trackId && item.effectiveStartDateTime.getTime() === effective.effectiveStartDateTime.getTime());

  // Structured data (docs/FEATURES.md, "Structured data for search engines"):
  // the same rule as the event page, with the event as the superEvent.
  const structuredData = eventPageEmitsStructuredData({
    indexable: shouldIndexPublicEvent(event.status, event.privacyType, event.listedPublicly),
    websiteReleased: event.page?.isPublished === true,
  })
    ? sessionJsonLd(
        await getRequestOrigin(),
        { name: org.name, slug: org.slug },
        {
          title: event.title,
          slug: event.slug,
          description: event.description,
          status: event.status,
          start: event.startDateTime,
          end: event.endDateTime,
          timezone: event.timezone,
          coverImageUrl: event.coverImageUrl,
          place: { isOnline: event.isOnline, location: event.location, mapLinkUrl: event.mapLinkUrl },
        },
        {
          title: session.title,
          slug: session.slug,
          descriptionText: session.descriptionHtml ? richTextSummarySource(session.descriptionHtml) : "",
          start: effective.effectiveStartDateTime,
          end: effective.effectiveEndDateTime,
          performers: speakers,
        },
      )
    : null;

  // Personal agenda star (docs/FEATURES.md, "Personal agenda"): live events with agendas turned on only.
  const agenda = await programmeAgendaState({ id: event.id, status: event.status, websiteReleased: event.page?.isPublished === true, agendaEnabled: event.page?.agendaEnabled === true });

  const page = (
    <div style={accentStyle(event.page?.accentColor)} className="yy-accent-scope grid gap-10 md:grid-cols-[minmax(0,1fr)_300px] md:gap-14">
      <JsonLd data={structuredData} />
      {/* Page visits (docs/FEATURES.md): live pages only, never an organiser's own preview. */}
      {!access.preview && event.status === "PUBLISHED" && event.page?.isPublished === true ? <PageVisitBeacon eventId={event.id} orgSlug={org.slug} eventSlug={event.slug} /> : null}
      <article className="flex min-w-0 flex-col gap-5">
        <Breadcrumb items={[{ label: event.title, href: `/${org.slug}/${event.slug}` }, { label: "Programme", href: `/${org.slug}/${event.slug}/schedule` }]} />
        <div className="flex flex-wrap gap-1.5">
          <Chip tone="accent" size="sm">{session.track.name}</Chip>
          {session.type ? <Chip size="sm">{session.type}</Chip> : null}
        </div>
        <h1 className="text-display-m wrap-anywhere text-ink">{session.title}</h1>
        {agenda.enabled ? (
          <div className="flex flex-col gap-1">
            <SessionStar sessionId={session.id} sessionTitle={session.title} showLabel className="self-start" />
            <AgendaError />
          </div>
        ) : null}
        <p className="flex flex-wrap gap-x-6 gap-y-1 text-body-ui text-ink-secondary">
          <span><strong className="text-ink">{formatDayShort(effective.effectiveStartDateTime, event.timezone)}</strong> · {formatTimeRange(effective.effectiveStartDateTime, effective.effectiveEndDateTime, event.timezone)}</span>
          <span>{session.track.name}</span>
        </p>
        {session.descriptionHtml ? <div className="yy-prose max-w-[640px] text-body-l" dangerouslySetInnerHTML={{ __html: sanitizeRichText(session.descriptionHtml) }} /> : null}
        {speakers.length > 0 ? (
          <section aria-labelledby="session-speakers" className="mt-3">
            <h2 id="session-speakers" className="mb-3 text-h3 text-ink">{speakers.length === 1 ? "Speaker" : "Speakers"}</h2>
            <ul className="grid max-w-[560px] gap-2.5">
              {speakers.map((speaker) => (
                <li key={speaker.id}>
                  <Link href={`/${org.slug}/${event.slug}/speakers/${speaker.slug}`} className="flex items-center gap-3.5 rounded-lg border border-line bg-canvas p-4 transition-colors hover:bg-subtle">
                    <Avatar name={speaker.name} src={speaker.photoUrl} size="lg" tone="accent" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[16px] font-bold text-ink">{speaker.name}</span>
                      <span className="block text-sm text-ink-muted">{[speaker.headline, speaker.organisation].filter(Boolean).join(" · ")}</span>
                    </span>
                    <ArrowRight aria-hidden className="size-4 text-ink-muted" />
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {resources.length > 0 ? (
          <section aria-labelledby="session-resources" className="mt-3">
            <h2 id="session-resources" className="mb-3 text-h3 text-ink">Resources</h2>
            <ul className="grid max-w-[560px] gap-2.5">
              {resources.map((resource) => (
                <li key={resource.id}>
                  <a
                    href={resource.href}
                    {...(resource.download ? { download: true } : { target: "_blank", rel: "noopener noreferrer" })}
                    className="flex items-center gap-3.5 rounded-lg border border-line bg-canvas p-4 transition-colors hover:bg-subtle"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block wrap-anywhere text-[16px] font-bold text-ink">{resource.title}</span>
                      {resource.detail || resource.description ? <span className="block text-sm text-ink-muted">{[resource.detail, resource.description].filter(Boolean).join(" · ")}</span> : null}
                    </span>
                    {resource.download ? <FileDown aria-hidden className="size-4 text-ink-muted" /> : <ArrowUpRight aria-hidden className="size-4 text-ink-muted" />}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </article>

      {nextOnTrack || alsoNow.length > 0 ? (
        <aside className="flex flex-col gap-6 md:pt-1">
          {nextOnTrack ? (
            <div>
              <h2 className="mb-2 text-overline text-ink-muted">Next on {session.track.name}</h2>
              <Link href={`/${org.slug}/${event.slug}/sessions/${nextOnTrack.slug}`} className="block rounded-lg border border-line bg-canvas p-4 transition-colors hover:bg-subtle">
                <span className="block text-sm font-bold text-accent-text">{formatTime(nextOnTrack.effectiveStartDateTime, event.timezone)}</span>
                <span className="mt-1 block text-[16px] font-bold text-ink">{nextOnTrack.title}</span>
                {nextOnTrack.speakers.length > 0 ? <span className="mt-0.5 block text-sm text-ink-muted">{nextOnTrack.speakers.map((item) => item.speaker.name).join(", ")}</span> : null}
              </Link>
            </div>
          ) : null}
          {alsoNow.length > 0 ? (
            <div>
              <h2 className="mb-2 text-overline text-ink-muted">Also at {formatTime(effective.effectiveStartDateTime, event.timezone)}</h2>
              <ul className="flex flex-col gap-2.5">
                {alsoNow.map((item) => (
                  <li key={item.id}>
                    <Link href={`/${org.slug}/${event.slug}/sessions/${item.slug}`} className="block rounded-lg border border-line bg-canvas p-4 transition-colors hover:bg-subtle">
                      <span className="block text-sm font-semibold text-ink-secondary">{item.track.name}</span>
                      <span className="mt-1 block text-[16px] font-bold text-ink">{item.title}</span>
                      {item.speakers.length > 0 ? <span className="mt-0.5 block text-sm text-ink-muted">{item.speakers.map((entry) => entry.speaker.name).join(", ")}</span> : null}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </aside>
      ) : null}
    </div>
  );

  return agenda.enabled ? (
    <ProgrammeAgendaProvider orgSlug={org.slug} eventSlug={event.slug} eventId={event.id} accountStarredIds={agenda.accountStarredIds}>
      {page}
    </ProgrammeAgendaProvider>
  ) : (
    page
  );
}
