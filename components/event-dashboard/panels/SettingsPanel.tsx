import { prisma } from "@/lib/db";
import { toEventClientDto } from "@/lib/eventDto";
import type { EventDashboardContext } from "@/lib/eventDashboard/context";
import { loadCollaboratorGrantsForReview } from "@/lib/core/memberAccessCleanup";
import { CollaboratorInvitePanel } from "@/components/event/CollaboratorInvitePanel";
import { EventManageMore } from "@/components/dashboard/EventManageMore";
import { loadJudgingSettingsCard } from "@/lib/eventDashboard/judging";
import { JudgingSettingsCard } from "./JudgingPanelSetup";
import { NoPermission } from "./shared";
import { EventRetentionCard } from "@/components/event-dashboard/EventRetentionCard";
import { loadRetentionSettings } from "@/lib/retention/settings";
import { organisationGuestMonths } from "@/lib/retention/policy";

/**
 * `judgingInUse`: whether the dashboard shows the Judging tab. While it does
 * not, owners and admins turn hackathon submissions on from here
 * (docs/HACKATHON.md); once on, the settings move to the Judging tab.
 */
export async function SettingsPanel({ ctx, judgingInUse = false }: { ctx: EventDashboardContext; judgingInUse?: boolean }) {
  const { event, permissions, organisation } = ctx;
  const judgingCard = !judgingInUse && permissions.canManageJudging ? await loadJudgingSettingsCard(ctx) : null;
  const settings = {
    changeAddress: permissions.canChangeEventAddress,
    clone: permissions.canCloneEvent,
    embed: permissions.canEmbedEvent,
    delete: permissions.canDeleteEvent,
  };
  const anySetting = settings.changeAddress || settings.clone || settings.embed || settings.delete;
  // An event's shorter retention period (docs/RETENTION.md): events.manage (owners, admins, or a custom role with it); grouped events follow their group.
  const retention = permissions.canEditEventDetails && !event.eventGroupId ? await loadRetentionSettings(organisation.id) : null;
  const [collaborators, pending, presets, needReview] = permissions.canManageCollaborators
    ? await Promise.all([
        prisma.eventCollaborator.findMany({ where: { eventId: event.id }, include: { user: { select: { name: true, email: true } } }, orderBy: { createdAt: "asc" } }),
        prisma.eventCollaboratorInvite.findMany({ where: { eventId: event.id, usedAt: null, expiresAt: { gt: ctx.now } }, select: { id: true, email: true, expiresAt: true, permissions: true }, orderBy: { createdAt: "desc" } }),
        prisma.collaboratorPreset.findMany({ where: { organisationId: organisation.id }, orderBy: { name: "asc" }, select: { id: true, name: true, permissions: true } }),
        // Given by someone who no longer manages co-organisers here (docs/PERMISSIONS.md, "When a member loses access").
        loadCollaboratorGrantsForReview(prisma, organisation.id, { eventId: event.id }),
      ])
    : [[], [], [], []];
  const reviewIds = new Set(needReview.map((grant) => grant.id));
  return (
    <div className="flex flex-col gap-5">
      {permissions.canManageCollaborators ? (
        <CollaboratorInvitePanel
          organisationSlug={organisation.slug}
          organisationName={organisation.name}
          eventId={event.id}
          now={ctx.now.toISOString()}
          collaborators={collaborators.map((c) => ({ id: c.id, name: c.user.name, email: c.user.email, permissions: c.permissions, needsReview: reviewIds.has(c.id) }))}
          pendingInvites={pending.map((invite) => ({ id: invite.id, email: invite.email, expiresAt: invite.expiresAt.toISOString(), permissions: invite.permissions }))}
          presets={presets}
        />
      ) : null}
      {retention ? (
        <EventRetentionCard organisationSlug={organisation.slug} eventId={event.id} initialMonths={event.retentionMonths} organisationMonths={organisationGuestMonths(retention)} />
      ) : null}
      {judgingCard ? <JudgingSettingsCard scope={judgingCard.scope} settings={judgingCard.settings} now={ctx.now.toISOString()} /> : null}
      {anySetting ? (
        <EventManageMore organisationSlug={organisation.slug} event={toEventClientDto(event)} can={settings} />
      ) : null}
      {!permissions.canManageCollaborators && !anySetting && !judgingCard && !retention ? (
        <NoPermission>Your role doesn&apos;t include this event&apos;s settings, co-organisers, or deleting it.</NoPermission>
      ) : null}
    </div>
  );
}
