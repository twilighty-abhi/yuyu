import type { RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadRsvpStatusCounts } from "@/lib/eventDashboard/data";
import { formatRelativeTime } from "@/lib/format/datetime";
import { EventBroadcastPanel } from "@/components/broadcasts/EventBroadcastPanel";
import { loadEventBroadcastDraftForUser } from "@/lib/core/broadcasts";
import { NoPermission } from "./shared";
import { DEFAULT_BROADCAST_DESIGN, isBroadcastDesign } from "@/lib/email/broadcastDesigns";
import { AttendanceCheckCard } from "@/components/event-dashboard/emails/AttendanceCheckCard";
import { loadAttendanceCheckCard } from "@/lib/eventDashboard/attendanceCheckCard";
import { loadBroadcastReach } from "@/lib/eventDashboard/emailReach";
import { canEmailFollowers, loadFollowerAnnouncementState } from "@/lib/core/followers";
import { AnnounceToFollowersCard } from "@/components/followers/AnnounceToFollowersCard";
import { SendPushCard } from "@/components/push/SendPushCard";
import { countEventPushReachForUser } from "@/lib/core/push";

export async function EmailsPanel({ ctx }: { ctx: EventDashboardContext }) {
  const { event, permissions, organisation, now, userId } = ctx;
  if (!permissions.canSendEmails) return <NoPermission>You do not have permission to email attendees.</NoPermission>;
  const [records, counts, branding, savedDraft, attendanceCheck] = await Promise.all([
    prisma.eventBroadcast.findMany({
      where: { eventId: event.id },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: { id: true, subject: true, body: true, design: true, statuses: true, attendance: true, recipientCount: true, deliveredCount: true, failedCount: true, skippedCount: true, bouncedCount: true, essentialNotice: true, createdAt: true, createdBy: { select: { name: true } } },
    }),
    loadRsvpStatusCounts(event.id),
    prisma.event.findUnique({ where: { id: event.id }, select: { coverImageUrl: true, page: { select: { accentColor: true } } } }),
    // Only the signed-in organiser's own draft, through the composer's own access check.
    loadEventBroadcastDraftForUser(userId, { organisationSlug: organisation.slug, eventId: event.id }),
    // Same audience rule as broadcasts (`canSendEmails`, checked above). Not
    // offered for events in an event group, where people share the contact's
    // email (docs/EVENT_GROUPS.md).
    event.eventGroupId ? Promise.resolve(null) : loadAttendanceCheckCard(event, now),
  ]);
  const reach = await loadBroadcastReach(event.id, records);
  // "Tell your followers" (docs/FOLLOWERS.md): only for holders of `followers.email`.
  const followers = (await canEmailFollowers(userId, organisation.id)) ? await loadFollowerAnnouncementState(organisation.id, event.id, now) : null;
  // "Send push" (docs/PUSH_NOTIFICATIONS.md): only while web push is on; the same `guests.email` rule, checked inside.
  const pushReach = await countEventPushReachForUser(userId, { organisationSlug: organisation.slug, eventId: event.id, statuses: ["CONFIRMED"], attendance: "ANY" });
  const brand = { accentColor: branding?.page?.accentColor ?? null, coverImageUrl: branding?.coverImageUrl ?? null };
  const statusCounts: Record<RsvpStatus, number> = {
    CONFIRMED: counts.confirmed,
    WAITLISTED: counts.waitlisted,
    PENDING_APPROVAL: counts.pendingApproval,
    REJECTED: counts.rejected,
  };
  return (
    <div className="flex flex-col gap-8">
      {followers ? (
        <AnnounceToFollowersCard
          organisationSlug={organisation.slug}
          eventId={event.id}
          organisationName={organisation.name}
          data={{
            followers: followers.followers,
            block: followers.notifiedAt ? null : followers.block,
            sent: followers.notifiedAt ? { label: formatRelativeTime(followers.notifiedAt, event.timezone, now), count: followers.notifiedCount ?? 0 } : null,
          }}
        />
      ) : null}
      {attendanceCheck ? <AttendanceCheckCard organisationSlug={organisation.slug} eventId={event.id} data={attendanceCheck} canChangeRelease={permissions.canManageRegistrations} /> : null}
      {pushReach.ok ? <SendPushCard organisationSlug={organisation.slug} eventId={event.id} eventTitle={event.title} initialDevices={pushReach.data?.devices ?? 0} /> : null}
      <EventBroadcastPanel
        organisationSlug={organisation.slug}
        eventId={event.id}
        statusCounts={statusCounts}
        brand={brand}
        draft={savedDraft.ok ? (savedDraft.data?.draft ?? null) : null}
        history={records.map((row) => ({
          id: row.id,
          subject: row.subject,
          body: row.body,
          statuses: row.statuses,
          attendance: row.attendance,
          design: isBroadcastDesign(row.design) ? row.design : DEFAULT_BROADCAST_DESIGN,
          recipientCount: row.recipientCount,
          createdAt: row.createdAt.toISOString(),
          sentLabel: formatRelativeTime(row.createdAt, event.timezone, now),
          createdByName: row.createdBy?.name ?? null,
          essentialNotice: row.essentialNotice,
          reach: reach.get(row.id) ?? null,
        }))}
      />
    </div>
  );
}
