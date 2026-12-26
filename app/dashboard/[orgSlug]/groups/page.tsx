import Link from "next/link";
import { ChevronRight, Layers } from "lucide-react";
import type { Metadata } from "next";
import { requireOrgPermission } from "@/lib/permissions";
import { listEventGroups } from "@/lib/core/eventGroups";
import { formatDayShort } from "@/lib/format/datetime";
import { Chip, EmptyState, PageHeader } from "@/components/ui/display";
import { CreateEventGroupDialog } from "@/components/event-groups/CreateEventGroupDialog";

export const metadata: Metadata = { title: "Event groups", robots: { index: false, follow: false } };

type Props = { params: Promise<{ orgSlug: string }> };

/** Event groups (docs/EVENT_GROUPS.md): organisation owners and admins only, like creating events. */
export default async function EventGroupsPage({ params }: Props) {
  const { orgSlug } = await params;
  const { organisation } = await requireOrgPermission(orgSlug, "events.manage");
  const groups = await listEventGroups(organisation.id);
  const now = new Date();
  const base = `/dashboard/${organisation.slug}/groups`;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Event groups"
        description="Put several events, such as days, workshops and talks, under one registration. Each event keeps its own places, guest list and check-in."
        actions={<CreateEventGroupDialog organisationSlug={organisation.slug} />}
      />
      {groups.length === 0 ? (
        <EmptyState icon={<Layers />} title="No event groups yet">
          Create a group, then add the events people can register for together.
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-2.5" aria-label="Event groups">
          {groups.map((group) => (
            <li key={group.id}>
              <Link href={`${base}/${group.id}`} className="flex items-center justify-between gap-3 rounded-lg border border-line bg-canvas p-4 transition-colors hover:bg-subtle">
                <span className="flex min-w-0 flex-col gap-1">
                  <span className="font-semibold text-ink">{group.title}</span>
                  <span className="flex flex-wrap items-center gap-2 text-caption text-ink-muted">
                    <span>
                      {formatDayShort(group.startDateTime, group.timezone, now)} – {formatDayShort(group.endDateTime, group.timezone, now)}
                    </span>
                    <span>
                      {group.eventCount} {group.eventCount === 1 ? "event" : "events"}
                    </span>
                    {group.isPublished ? null : <Chip size="sm" tone="warning">Not published</Chip>}
                  </span>
                </span>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-ink-muted" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
