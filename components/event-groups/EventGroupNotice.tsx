import Link from "next/link";
import { Layers } from "lucide-react";
import { getEventGroupMembership } from "@/lib/core/eventGroups";
import { GROUP_ROLE_LABELS } from "@/lib/eventGroupRules";

/**
 * Shown on a grouped event's dashboard (docs/EVENT_GROUPS.md): which group it
 * is in and its role. Only owners and admins, who manage groups, get the link.
 */
export async function EventGroupNotice(props: { organisationId: string; organisationSlug: string; eventId: string; canManageGroups: boolean }) {
  const membership = await getEventGroupMembership(props.organisationId, props.eventId);
  if (!membership) return null;
  const title = props.canManageGroups ? (
    <Link href={`/dashboard/${props.organisationSlug}/groups/${membership.groupId}`} className="font-semibold underline underline-offset-4">
      {membership.title}
    </Link>
  ) : (
    <strong>{membership.title}</strong>
  );
  return (
    <div role="status" className="flex items-start gap-3 rounded-lg border border-line bg-subtle px-4 py-3 text-body-ui text-ink">
      <Layers aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-muted" />
      <p className="min-w-0 flex-1">
        Part of the event group {title}, as {GROUP_ROLE_LABELS[membership.role].toLowerCase()}. People register for it through the group, and its registration questions are set on the group.
      </p>
    </div>
  );
}
