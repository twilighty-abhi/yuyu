import Link from "next/link";
import { groupPagePath } from "@/lib/passTokens";
import { notFound } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import type { Metadata } from "next";
import { hasOrgPermission, requireOrgPermission } from "@/lib/permissions";
import { getEventGroupForOrganiser, listGroupCandidates } from "@/lib/core/eventGroups";
import { formatDayTime } from "@/lib/format/datetime";
import { zonedDatetimeLocalValue } from "@/lib/timeZone";
import { DangerZone, PageHeader } from "@/components/ui/display";
import { EventGroupDetailsForm } from "@/components/event-groups/EventGroupDetailsForm";
import { GroupEventsManager } from "@/components/event-groups/GroupEventsManager";
import { DeleteEventGroupButton } from "@/components/event-groups/DeleteEventGroupButton";
import { PublishEventGroupButton } from "@/components/event-groups/PublishEventGroupButton";
import { RemoveGroupPersonalDataButton } from "@/components/event-groups/RemoveGroupPersonalDataButton";
import { getGroupPersonalDataStatus } from "@/lib/core/groupPersonalData";
import { getGroupRetention } from "@/lib/retention/settings";
import { formatDate } from "@/lib/format/datetime";
import { EventRegistrationFormEditor } from "@/components/registration/EventRegistrationFormEditor";
import { GroupLinkShare } from "@/components/event-groups/GroupLinkShare";
import { GroupAnalyticsSection } from "@/components/event-groups/GroupAnalyticsSection";
import { ShortLinkControl } from "@/components/event-dashboard/overview/ShortLinkControl";
import { getRequestOrigin } from "@/lib/publicUrl";
import { PageVisitsCard } from "@/components/analytics/PageVisitsCard";
import { loadGroupPageVisits } from "@/lib/pageAnalytics/read";
import { isPageAnalyticsEnabled } from "@/lib/pageAnalytics/record";
import { GroupFormFunnelCard } from "@/components/analytics/FormFunnelCard";
import { GroupFieldDropOffCard } from "@/components/analytics/FieldDropOffCard";

export const metadata: Metadata = { title: "Manage event group", robots: { index: false, follow: false } };

type Props = { params: Promise<{ orgSlug: string; groupId: string }> };

const STATUS_LABELS: Record<string, string> = { DRAFT: "Draft", PUBLISHED: "Published", HIDDEN: "Hidden", CANCELLED: "Cancelled" };

/** One event group (docs/EVENT_GROUPS.md). Owners and admins only; another organisation's group is a 404. */
export default async function EventGroupPage({ params }: Props) {
  const { orgSlug, groupId } = await params;
  const { organisation, membership } = await requireOrgPermission(orgSlug, "events.manage");
  // Removing personal details can't be undone: owners and admins only (guests.removeData).
  const canRemovePersonalData = hasOrgPermission(membership, "guests.removeData");
  const group = await getEventGroupForOrganiser(organisation.id, groupId);
  if (!group) notFound();
  const now = new Date();
  const [candidates, personalData, visits, countingOn, retention] = await Promise.all([
    listGroupCandidates(organisation.id),
    getGroupPersonalDataStatus(organisation.id, group.id),
    // Page visits (docs/EVENT_GROUPS.md): owners and admins only, as this whole page is.
    loadGroupPageVisits(group.id, now),
    isPageAnalyticsEnabled(),
    // The organisation's retention policy (docs/RETENTION.md), counted from the group's end.
    getGroupRetention(organisation.id, group.id),
  ]);
  const retentionLine = retention?.next
    ? ` Under your retention policy, bookings' personal details will be removed on ${formatDate(retention.next.removeOn, group.timezone)}.`
    : retention?.progress.guestsRemovedAt
      ? ` Bookings' personal details were removed under your retention policy on ${formatDate(retention.progress.guestsRemovedAt, group.timezone)}.`
      : "";
  if (!personalData) notFound();
  const storedDetails = personalData.guardianDetails + personalData.consents + personalData.answers;
  const registered = group.events.reduce((sum, event) => sum + event.registrations, 0);
  // Only a published group page is worth sharing: an unpublished one is a 404 for everyone else.
  const origin = await getRequestOrigin();
  const publicUrl = group.isPublished ? `${origin}${groupPagePath(organisation.slug, group.slug)}` : null;

  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-3">
        <Link href={`/dashboard/${organisation.slug}/groups`} className="inline-flex items-center gap-1 self-start text-sm font-semibold text-ink-muted hover:text-ink">
          <ChevronLeft aria-hidden className="size-4" />
          Event groups
        </Link>
        <PageHeader title={group.title} description="One registration for several events. Each event keeps its own places, waitlist, guest list and check-in." />
        <div className="flex flex-col gap-3 rounded-lg border border-line bg-subtle p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-body-ui text-ink" role="status">
            {group.isPublished
              ? "Published: people can register on the group page. Each person's pass QR checks them in at each event they registered for, and adds them at walk-in events."
              : "Not published: registration opens once you publish the group. Publish at least one of its events first."}{" "}
            <Link href={groupPagePath(organisation.slug, group.slug)} className="font-semibold underline underline-offset-4">
              {group.isPublished ? "Open the group page" : "Preview the group page"}
            </Link>
          </p>
          <PublishEventGroupButton organisationSlug={organisation.slug} groupId={group.id} isPublished={group.isPublished} />
        </div>
        {publicUrl ? <GroupLinkShare url={publicUrl} groupSlug={group.slug} /> : null}
        {/* This page is for owners and admins only, the same people who may manage short links. */}
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-canvas p-4">
          <ShortLinkControl
            organisationSlug={organisation.slug}
            groupId={group.id}
            title={group.title}
            origin={origin}
            initialCode={group.shortCode}
            canManage
            published={group.isPublished}
          />
          <p className="text-caption text-ink-muted">
            {group.isPublished
              ? "A short address for the group page, for posters and messages. Regenerating it stops the old one working."
              : "A short address for the group page. It opens the page once the group is published."}
          </p>
        </div>
      </div>

      {visits ? <PageVisitsCard visits={visits} scope="group" countingOff={!countingOn} /> : null}

      <EventGroupDetailsForm
        organisationSlug={organisation.slug}
        groupId={group.id}
        initial={{
          title: group.title,
          description: group.description,
          coverImageUrl: group.coverImageUrl ?? "",
          startDateTime: zonedDatetimeLocalValue(new Date(group.startDateTime), group.timezone),
          endDateTime: zonedDatetimeLocalValue(new Date(group.endDateTime), group.timezone),
          timezone: group.timezone,
          location: group.location,
          mapLinkUrl: group.mapLinkUrl ?? "",
          allowChildren: group.allowChildren,
          maxChildrenPerRegistration: group.maxChildrenPerRegistration,
          collectMinorDetails: group.collectMinorDetails,
          minorAgeLimit: group.minorAgeLimit,
          activitiesNeedMainEntry: group.activitiesNeedMainEntry,
          accentColor: group.accentColor ?? "",
        }}
        legacyPeoplePerBooking={group.maxPeoplePerBooking}
      />

      <GroupEventsManager
        organisationSlug={organisation.slug}
        groupId={group.id}
        events={group.events.map((event) => ({
          id: event.id,
          title: event.title,
          when: formatDayTime(event.startDateTime, event.timezone),
          statusLabel: STATUS_LABELS[event.status] ?? event.status,
          isDraft: event.status === "DRAFT",
          groupRole: event.groupRole,
          registrations: event.registrations,
        }))}
        candidates={candidates.map((candidate) => ({
          id: candidate.id,
          title: candidate.title,
          when: formatDayTime(candidate.startDateTime, candidate.timezone),
          reason: candidate.reason,
          isPublished: candidate.isPublished,
        }))}
      />

      <GroupAnalyticsSection organisationId={organisation.id} organisationSlug={organisation.slug} groupId={group.id} />
      {/* Registration form counting (docs/EVENT_GROUPS.md): owners and admins only, as this whole page is. */}
      <GroupFormFunnelCard groupId={group.id} now={now} />
      <GroupFieldDropOffCard groupId={group.id} now={now} />

      <section aria-labelledby="group-questions-title" className="flex flex-col gap-3">
        <div>
          <h2 id="group-questions-title" className="text-h3 text-ink">Registration questions</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">Asked once when people register through this group, for all its events.</p>
        </div>
        <EventRegistrationFormEditor organisationSlug={organisation.slug} groupId={group.id} fields={group.fields} />
      </section>

      <DangerZone
        title="Remove personal details"
        description={(
          !personalData.ended
            ? `After the group ends (${formatDayTime(personalData.endsAt, group.timezone)}), you can delete guardian details, minor flags, consent records and answers to the group's questions. Attendance and check-ins are kept.`
            : storedDetails > 0
              ? `${storedDetails} stored item${storedDetails === 1 ? "" : "s"}: guardian details, minor flags, consent records and answers to the group's questions. Remove them once you no longer need them; attendance and check-ins are kept.${personalData.removedAt ? ` Last removed ${formatDayTime(personalData.removedAt, group.timezone)}.` : ""}`
              : personalData.removedAt
                ? `Removed ${formatDayTime(personalData.removedAt, group.timezone)}. Attendance and check-ins are kept.`
                : "This group holds no guardian details or answers to remove."
        ) + retentionLine + (canRemovePersonalData ? "" : " Only organisation owners and admins can remove them.")}
        action={canRemovePersonalData ? <RemoveGroupPersonalDataButton organisationSlug={organisation.slug} groupId={group.id} disabled={!personalData.ended || storedDetails === 0} /> : null}
      />

      <DangerZone
        title="Delete this group"
        description={registered > 0 ? "People have registered for events in this group, so it can't be deleted." : "Its events stay and become ordinary events again."}
        action={<DeleteEventGroupButton organisationSlug={organisation.slug} groupId={group.id} title={group.title} disabled={registered > 0} />}
      />
    </div>
  );
}
