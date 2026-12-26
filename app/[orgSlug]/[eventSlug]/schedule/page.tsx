import Link from "next/link";
import { notFound } from "next/navigation";
import { ContentVisibility, EventPrivacyType } from "@prisma/client";
import { prisma } from "@/lib/db";
import { effectiveEventProgram } from "@/lib/eventProgram";
import { resolvePublicEventAccess } from "@/lib/publicEventAccess";
import { PageVisitBeacon } from "@/components/analytics/PageVisitBeacon";
import { accentStyle } from "@/lib/theme/accent";
import { formatDayLong, formatTime, formatTimeZoneName } from "@/lib/format/datetime";
import { Breadcrumb } from "@/components/event/Breadcrumb";
import { Chip, EmptyState } from "@/components/ui/display";
import { cn } from "@/lib/cn";
import type { Metadata } from "next";
import { SubscribeCalendarMenu } from "@/components/calendar/SubscribeCalendarMenu";
import { programmeFeedPath } from "@/lib/calendarPaths";
import { getRequestOrigin } from "@/lib/publicUrl";
import { AgendaNote, ProgrammeAgendaProvider, SessionStar } from "@/components/agenda/ProgrammeAgenda";
import { programmeAgendaState } from "@/lib/agendaPage";

export const metadata: Metadata = { title: "Event programme" };

export default async function EventSchedulePage({ params }: { params: Promise<{ orgSlug: string; eventSlug: string }> }) {
  const { orgSlug, eventSlug } = await params;
  const org = await prisma.organisation.findUnique({ where: { slug: orgSlug } });
  if (!org) notFound();
  const event = await prisma.event.findUnique({ where: { organisationId_slug: { organisationId: org.id, slug: eventSlug } }, include: { page: { select: { isPublished: true, accentColor: true, agendaEnabled: true } }, scheduleTracks: { orderBy: { sortOrder: "asc" }, include: { sessions: { where: { visibility: ContentVisibility.PUBLISHED }, orderBy: [{ startDateTime: "asc" }, { sortOrder: "asc" }], include: { speakers: { where: { speaker: { visibility: ContentVisibility.PUBLISHED } }, include: { speaker: { select: { name: true } } }, orderBy: { sortOrder: "asc" } } } } } } } });
  if (!event) notFound();
  const access = await resolvePublicEventAccess({ organisationId: org.id, eventId: event.id, status: event.status, privacyType: event.privacyType, websiteReleased: event.page?.isPublished ?? false });
  if (!access.allowed) notFound();
  const tracks = event.scheduleTracks.map((track) => ({ ...track, sessions: effectiveEventProgram(track.sessions) })).filter((track) => track.sessions.length > 0);
  const zone = formatTimeZoneName(event.startDateTime, event.timezone);
  // The public programme feed (docs/FEATURES.md, "Calendar feeds"): never for invite-only events or a preview.
  const feedUrl =
    event.status === "PUBLISHED" && event.page?.isPublished === true && event.privacyType !== EventPrivacyType.INVITE_ONLY && tracks.length > 0
      ? `${await getRequestOrigin()}${programmeFeedPath(org.slug, event.slug)}`
      : null;
  // Personal agenda stars (docs/FEATURES.md, "Personal agenda"): live events with agendas turned on only.
  const agenda = tracks.length > 0 ? await programmeAgendaState({ id: event.id, status: event.status, websiteReleased: event.page?.isPublished === true, agendaEnabled: event.page?.agendaEnabled === true }) : { enabled: false as const };

  const page = (
    <div style={accentStyle(event.page?.accentColor)} className="yy-accent-scope flex flex-col gap-6">
      {/* Page visits (docs/FEATURES.md): live pages only, never an organiser's own preview. */}
      {!access.preview && event.status === "PUBLISHED" && event.page?.isPublished === true ? <PageVisitBeacon eventId={event.id} orgSlug={org.slug} eventSlug={event.slug} /> : null}
      <Breadcrumb items={[{ label: event.title, href: `/${org.slug}/${event.slug}` }, { label: "Programme" }]} />
      <header>
        <h1 className="text-display-m text-ink">Programme</h1>
        <p className="mt-3 text-body-ui text-ink-muted">{formatDayLong(event.startDateTime, event.timezone)} · all times {zone}</p>
        {feedUrl ? (
          <div className="mt-4">
            <SubscribeCalendarMenu feedUrl={feedUrl} label="Subscribe to the programme" />
          </div>
        ) : null}
        {agenda.enabled ? (
          <div className="mt-4">
            <AgendaNote />
          </div>
        ) : null}
      </header>

      {tracks.length === 0 ? (
        <EmptyState title="The programme hasn’t been published yet">Check back soon for sessions and speakers.</EmptyState>
      ) : (
        <div className={cn("grid gap-5", tracks.length > 1 && "md:grid-cols-2", tracks.length > 2 && "lg:grid-cols-3")}>
          {tracks.map((track, trackIndex) => (
            <section key={track.id} aria-labelledby={`track-${track.id}`} className="flex flex-col gap-3">
              <h2 id={`track-${track.id}`} className="flex items-center gap-2 font-sans text-[17px] font-bold text-ink">
                <span aria-hidden className={cn("size-2.5 rounded-full", trackIndex === 0 ? "bg-accent" : "bg-ink-muted")} />
                {track.name}
              </h2>
              <ol className="flex flex-col gap-2.5">
                {track.sessions.map((session) => {
                  const late = session.cumulativeDelayMinutes > 0;
                  return (
                    <li key={session.id} className="relative">
                      <Link
                        href={`/${org.slug}/${event.slug}/sessions/${session.slug}`}
                        className={cn("block rounded-lg p-4 transition-colors", agenda.enabled && "pr-14", trackIndex === 0 ? "bg-accent-soft hover:brightness-[0.98]" : "bg-muted hover:bg-emphasis")}
                      >
                        <p className={cn("text-[13px] font-bold", trackIndex === 0 ? "text-accent-text" : "text-ink-secondary")}>
                          {formatTime(session.effectiveStartDateTime, event.timezone)} – {formatTime(session.effectiveEndDateTime, event.timezone)}
                          {session.type ? ` · ${session.type}` : ""}
                        </p>
                        <p className="mt-1 text-[17px] font-bold leading-snug text-ink">{session.title}</p>
                        {session.speakers.length > 0 ? <p className="mt-0.5 text-sm text-ink-secondary">{session.speakers.map((item) => item.speaker.name).join(", ")}</p> : null}
                        {late ? <Chip tone="warning" size="sm" className="mt-2">Running {session.cumulativeDelayMinutes} min late</Chip> : null}
                      </Link>
                      {/* A sibling of the link, never inside it: one control per element. */}
                      <SessionStar sessionId={session.id} sessionTitle={session.title} className="absolute right-2 top-2" />
                    </li>
                  );
                })}
              </ol>
            </section>
          ))}
        </div>
      )}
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
