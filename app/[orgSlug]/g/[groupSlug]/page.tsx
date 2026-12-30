import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CalendarDays, MapPin } from "lucide-react";
import { auth } from "@/lib/auth";
import { loadGroupPageForViewer } from "@/lib/groupPageViewer";
import { accentStyle } from "@/lib/theme/accent";
import { safeHttpUrl } from "@/lib/safeHttpUrl";
import { formatDayLong, formatTimeRange } from "@/lib/format/datetime";
import { Callout, Card } from "@/components/ui/display";
import { GroupRegistrationForm, type GroupFormEvent } from "@/components/group-passes/GroupRegistrationForm";
import { LostPassForm } from "@/components/group-passes/LostPassForm";
import { GroupDescription } from "@/components/group-passes/GroupDescription";
import { WholeCoverImage } from "@/components/media/WholeCoverImage";
import { GroupPageVisitBeacon } from "@/components/analytics/PageVisitBeacon";
import { JsonLd } from "@/components/seo/JsonLd";
import { getRequestOrigin } from "@/lib/publicUrl";
import { groupJsonLd } from "@/lib/structuredData";
import { loadIndexableGroupEvents } from "@/lib/structuredDataPages";

type Props = { params: Promise<{ orgSlug: string; groupSlug: string }> };

export const dynamic = "force-dynamic";

/**
 * Public event-group page (docs/EVENT_GROUPS.md). An unpublished group is
 * visible only to the organisation's owners and admins, as a preview; anyone
 * else gets the same not-found as an unknown address.
 */
async function loadForViewer(orgSlug: string, groupSlug: string) {
  const session = await auth();
  return loadGroupPageForViewer(orgSlug, groupSlug, session?.user?.id ?? null);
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
  const { group, preview, countVisit } = loaded;
  const mapUrl = group.mapLinkUrl ? safeHttpUrl(group.mapLinkUrl) : null;
  // Every open event is listed in the form as a choice; walk-in-only events
  // are shown there too, as "No registration needed", but can't be chosen.
  const formEvents: GroupFormEvent[] = group.events.map((event) => ({
    id: event.id,
    title: event.title,
    role: event.role,
    when: `${formatDayLong(event.startDateTime, event.timezone)}, ${formatTimeRange(event.startDateTime, event.endDateTime, event.timezone, { withZone: true })}`,
    location: event.location,
    startDateTime: event.startDateTime,
    endDateTime: event.endDateTime,
    placesLeft: event.placesLeft,
    full: event.full,
    noRegistration: event.noRegistration,
  }));
  const sameDay = formatDayLong(group.startDateTime, group.timezone) === formatDayLong(group.endDateTime, group.timezone);
  const dates = sameDay
    ? `${formatDayLong(group.startDateTime, group.timezone)}, ${formatTimeRange(group.startDateTime, group.endDateTime, group.timezone, { withZone: true })}`
    : `${formatDayLong(group.startDateTime, group.timezone)} – ${formatDayLong(group.endDateTime, group.timezone)}`;

  // Structured data (docs/FEATURES.md, "Structured data for search engines"):
  // a published group only, never an owner's preview; sub-events only for
  // the listed events that may be indexed on their own.
  const structuredData = group.isPublished && !preview
    ? groupJsonLd(await getRequestOrigin(), { name: group.organisationName, slug: group.organisationSlug }, {
        title: group.title,
        slug: group.slug,
        description: group.description,
        start: group.startDateTime,
        end: group.endDateTime,
        timezone: group.timezone,
        location: group.location,
        mapLinkUrl: group.mapLinkUrl,
        coverImageUrl: group.coverImageUrl,
        // Sold out when no event that takes registration has a place left;
        // no offer at all when the page lists none (walk-in-only events take none online).
        full: group.events.filter((event) => !event.noRegistration).every((event) => event.full),
        registrationOpen: group.events.some((event) => !event.noRegistration),
        subEvents: await loadIndexableGroupEvents(group.organisationId, group.id, group.events.map((event) => event.id)),
      })
    : null;

  // Form first (docs/EVENT_GROUPS.md, "Registering through a group"): a
  // compact header, then the registration form across the main width, with
  // the group's events listed inside it as the choices.
  return (
    <div style={accentStyle(group.accentColor)} className="yy-accent-scope mx-auto flex w-full max-w-[880px] flex-col gap-5 py-2 sm:py-6">
      <JsonLd data={structuredData} />
      {countVisit ? <GroupPageVisitBeacon groupId={group.id} orgSlug={group.organisationSlug} groupSlug={group.slug} /> : null}
      {preview ? (
        <Callout tone="warning" role="status" title="Preview — not published">
          Only people who manage {group.organisationName}&apos;s events can see this page. Registering here creates real passes.
        </Callout>
      ) : null}

      {group.coverImageUrl ? (
        // The cover as a banner across the top, as on an event page, shown
        // whole. Covers are uploaded through the validated image pipeline.
        <WholeCoverImage src={group.coverImageUrl} alt={`${group.title} cover`} className="aspect-[16/7] w-full rounded-xl" />
      ) : null}

      <header className="flex min-w-0 items-start gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <p className="truncate text-caption text-ink-muted">{group.organisationName}</p>
          <h1 className="text-h2 min-w-0 wrap-anywhere text-accent-text">{group.title}</h1>
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-body-ui text-ink">
            <span className="flex min-w-0 items-center gap-1.5">
              <CalendarDays aria-hidden className="size-4 shrink-0 text-ink-muted" />
              <span className="min-w-0 break-words">{dates}</span>
            </span>
            {group.location ? (
              <span className="flex min-w-0 items-center gap-1.5">
                <MapPin aria-hidden className="size-4 shrink-0 text-ink-muted" />
                {mapUrl ? (
                  <a href={mapUrl} target="_blank" rel="noopener noreferrer" className="min-w-0 break-words underline underline-offset-4">
                    {group.location}
                    <span className="sr-only"> (opens a map in a new tab)</span>
                  </a>
                ) : (
                  <span className="min-w-0 break-words">{group.location}</span>
                )}
              </span>
            ) : null}
          </p>
          {group.description ? <GroupDescription text={group.description} /> : null}
        </div>
      </header>

      <Card as="section" padding="lg" aria-labelledby="group-register-title" className="flex min-w-0 flex-col gap-5">
        <h2 id="group-register-title" className="text-h3 text-ink">Register</h2>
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
            settings: field.askChildren ? { ...field.settings, askChildren: true } : field.settings,
            askPer: field.askPer,
          }))}
          allowChildren={group.allowChildren}
          maxChildren={group.maxChildrenPerRegistration}
          collectMinorDetails={group.collectMinorDetails}
          minorAgeLimit={group.minorAgeLimit}
          activitiesNeedMainEntry={group.activitiesNeedMainEntry}
          // Registration form counting (docs/EVENT_GROUPS.md): the same visitors as page visits, never owners, admins or previews.
          funnelGroupId={countVisit ? group.id : null}
        />
      </Card>

      <Card as="section" padding="lg" aria-labelledby="group-lost-title" className="flex flex-col gap-3">
        <h2 id="group-lost-title" className="text-h4 text-ink">Lost your pass?</h2>
        <LostPassForm orgSlug={group.organisationSlug} groupSlug={group.slug} preview={!group.isPublished} />
      </Card>
    </div>
  );
}
