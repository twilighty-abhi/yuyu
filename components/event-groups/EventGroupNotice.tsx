import Link from "next/link";
import { Layers } from "lucide-react";
import { getEventGroupMembership } from "@/lib/core/eventGroups";
import { GROUP_ROLE_LABELS } from "@/lib/eventGroupRules";

/**
 * Shown on a grouped event's dashboard (docs/EVENT_GROUPS.md). Owners and
 * admins, who manage groups, see the group's name, the event's role and a
 * link; everyone else (members, co-organisers) sees only that registration
 * runs through a group, since groups are not theirs to see.
 */
export async function EventGroupNotice(props: { organisationId: string; organisationSlug: string; eventId: string; canManageGroups: boolean }) {
  const message = props.canManageGroups ? await managerMessage(props) : "This event is part of an event group. People register for it through the group.";
  if (!message) return null;
  return (
    <div role="status" className="flex items-start gap-3 rounded-lg border border-line bg-subtle px-4 py-3 text-body-ui text-ink">
      <Layers aria-hidden className="mt-0.5 size-4 shrink-0 text-ink-muted" />
      <p className="min-w-0 flex-1">{message}</p>
    </div>
  );
}

async function managerMessage(props: { organisationId: string; organisationSlug: string; eventId: string }) {
  const membership = await getEventGroupMembership(props.organisationId, props.eventId);
  if (!membership) return null;
  return (
    <>
      Part of the event group{" "}
      <Link href={`/dashboard/${props.organisationSlug}/groups/${membership.groupId}`} className="font-semibold underline underline-offset-4">
        {membership.title}
      </Link>
      , as {GROUP_ROLE_LABELS[membership.role].toLowerCase()}. People register for it through the group, and its registration questions are set on the group.
    </>
  );
}
