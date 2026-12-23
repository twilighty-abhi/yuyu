import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CalendarDays, MapPin } from "lucide-react";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canManageEvents, getMembership } from "@/lib/permissions";
import { loadPublicGroup, type PublicGroup } from "@/lib/core/groupPasses";
import { accentStyle } from "@/lib/theme/accent";
import { safeHttpUrl } from "@/lib/safeHttpUrl";
import { formatDayLong, formatDayTime, formatTimeRange } from "@/lib/format/datetime";
import { Callout, Card, Chip } from "@/components/ui/display";
import { GroupRegistrationForm, type GroupFormEvent } from "@/components/group-passes/GroupRegistrationForm";
import { LostPassForm } from "@/components/group-passes/LostPassForm";

type Props = { params: Promise<{ orgSlug: string; groupSlug: string }> };

export const dynamic = "force-dynamic";

/**
 * Public event-group page (docs/EVENT_GROUPS.md). An unpublished group is
 * visible only to the organisation's owners and admins, as a preview; anyone
 * else gets the same not-found as an unknown address.
 */
async function loadForViewer(orgSlug: string, groupSlug: string): Promise<{ group: PublicGroup; preview: boolean } | null> {
  const group = await loadPublicGroup(orgSlug, groupSlug);
  if (group) return { group, preview: false };
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return null;
  const organisation = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true } });
  if (!organisation || !canManageEvents(await getMembership(userId, organisation.id))) return null;
  const preview = await loadPublicGroup(orgSlug, groupSlug, { preview: true });
  return preview ? { group: preview, preview: true } : null;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { orgSlug, groupSlug } = await params;
  const loaded = await loadForViewer(orgSlug, groupSlug);
  if (!loaded) return { title: "Not found", robots: { index: false, follow: false } };
  const { group, preview } = loaded;
  return {
    title: group.title,
    description: group.description.slice(0, 200) || undefined,
    robots: preview ? { index: false, follow: false } : undefined,
    openGraph: preview
      ? undefined
      : { title: group.title, description: group.description.slice(0, 200) || undefined, type: "website", images: group.coverImageUrl ? [{ url: group.coverImageUrl }] : undefined },
  };
}

export default async function EventGroupPage({ params }: Props) {
  const { orgSlug, groupSlug } = await params;
  const loaded = await loadForViewer(orgSlug, groupSlug);
  if (!loaded) notFound();
  const { group, preview } = loaded;
  const mapUrl = group.mapLinkUrl ? safeHttpUrl(group.mapLinkUrl) : null;
  // Walk-in-only events need no registration: listed, but not offered in the form.
  const formEvents: GroupFormEvent[] = group.events.filter((event) => !event.noRegistration).map((event) => ({
    id: event.id,
    title: event.title,
    role: event.role,
    when: formatDayTime(event.startDateTime, event.timezone),
    startDateTime: event.startDateTime,
    endDateTime: event.endDateTime,
    placesLeft: event.placesLeft,
    full: event.full,
  }));
  const sameDay = formatDayLong(group.startDateTime, group.timezone) === formatDayLong(group.endDateTime, group.timezone);
  const dates = sameDay
    ? `${formatDayLong(group.startDateTime, group.timezone)}, ${formatTimeRange(group.startDateTime, group.endDateTime, group.timezone, { withZone: true })}`
    : `${formatDayLong(group.startDateTime, group.timezone)} – ${formatDayLong(group.endDateTime, group.timezone)}`;

  return (
    <div style={accentStyle(group.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[880px] flex-col gap-6 py-2 sm:py-6">
      {preview ? (
        <Callout tone="warning" role="status" title="Preview — not published">
          Only owners and admins of {group.organisationName} can see this page. Registering here creates real passes.
        </Callout>
      ) : null}

      <header className="flex flex-col gap-4">
        {group.coverImageUrl ? (
          // Covers are uploaded through the validated image pipeline and served from this site.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={group.coverImageUrl} alt="" className="aspect-[2/1] w-full rounded-2xl object-cover" />
        ) : null}
        <div className="flex flex-col gap-2">
          <p className="text-label text-ink-muted">{group.organisationName}</p>
          <h1 className="text-display-l min-w-0 wrap-anywhere text-accent-text">{group.title}</h1>
          <p className="flex items-center gap-2 text-body-ui text-ink">
            <CalendarDays aria-hidden className="size-4 shrink-0 text-ink-muted" />
            {dates}
          </p>
          {group.location ? (
            <p className="flex items-center gap-2 text-body-ui text-ink">
              <MapPin aria-hidden className="size-4 shrink-0 text-ink-muted" />
              {mapUrl ? (
                <a href={mapUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
                  {group.location}
                  <span className="sr-only"> (opens a map in a new tab)</span>
                </a>
              ) : (
                group.location
              )}
            </p>
          ) : null}
        </div>
        {group.description ? <p className="whitespace-pre-line text-body text-ink-secondary">{group.description}</p> : null}
      </header>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start">
        <section aria-labelledby="group-events-title" className="flex flex-col gap-3">
          <h2 id="group-events-title" className="text-h3 text-ink">Events</h2>
          {group.events.length === 0 ? (
            <p className="text-body-ui text-ink-muted">No events are open for registration right now.</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {group.events.map((event) => (
                <li key={event.id} className="flex flex-col gap-1 rounded-lg border border-line bg-canvas p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Chip size="sm" tone={event.role === "MAIN_ENTRY" ? "accent" : "neutral"}>{event.role === "MAIN_ENTRY" ? "Main entry" : "Activity"}</Chip>
                    {event.noRegistration ? <Chip size="sm" tone="success">No registration needed</Chip> : event.full ? <Chip size="sm" tone="warning">Full</Chip> : event.placesLeft != null ? <Chip size="sm">{event.placesLeft === 1 ? "1 place left" : `${event.placesLeft} places left`}</Chip> : null}
                  </div>
                  <p className="font-semibold text-ink">{event.title}</p>
                  <p className="text-caption text-ink-muted">
                    {formatDayLong(event.startDateTime, event.timezone)}, {formatTimeRange(event.startDateTime, event.endDateTime, event.timezone, { withZone: true })}
                    {event.location ? ` · ${event.location}` : ""}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="flex flex-col gap-4">
          <Card as="section" padding="lg" aria-labelledby="group-register-title" className="flex flex-col gap-4">
            <h2 id="group-register-title" className="text-h4 text-ink">Register</h2>
            <GroupRegistrationForm
              orgSlug={group.organisationSlug}
              groupSlug={group.slug}
              events={formEvents}
              questions={group.fields.map((field) => ({
                key: field.key,
                label: field.label,
                type: field.type,
                required: field.required,
                options: field.options,
                helpText: field.helpText,
                placeholder: field.placeholder,
                settings: field.settings,
                askPer: field.askPer,
              }))}
              collectMinorDetails={group.collectMinorDetails}
              maxPeoplePerBooking={group.maxPeoplePerBooking}
              minorAgeLimit={group.minorAgeLimit}
              activitiesNeedMainEntry={group.activitiesNeedMainEntry}
            />
          </Card>
          <Card as="section" padding="lg" aria-labelledby="group-lost-title" className="flex flex-col gap-3">
            <h2 id="group-lost-title" className="text-h4 text-ink">Lost your pass?</h2>
            <LostPassForm orgSlug={group.organisationSlug} groupSlug={group.slug} preview={!group.isPublished} />
          </Card>
        </div>
      </div>
    </div>
  );
}
