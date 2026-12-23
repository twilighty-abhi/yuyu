"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { EventGroupRole } from "@prisma/client";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, Chip, EmptyState } from "@/components/ui/display";
import { Dropdown, Field } from "@/components/ui/field";
import { useToast } from "@/components/feedback/ToastProvider";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { addEventToGroupAction, removeEventFromGroupAction, setEventGroupRoleAction } from "@/app/actions/event-groups";
import { GROUP_ROLE_DESCRIPTIONS, GROUP_ROLE_LABELS } from "@/lib/eventGroupRules";

export type GroupEventItem = {
  id: string;
  title: string;
  /** Pre-formatted in the event's own time zone. */
  when: string;
  statusLabel: string;
  isDraft: boolean;
  groupRole: EventGroupRole;
  registrations: number;
};

export type GroupCandidateItem = { id: string; title: string; when: string; reason: string | null; isPublished?: boolean };

const ROLES: EventGroupRole[] = ["MAIN_ENTRY", "ACTIVITY"];

function RoleSelect({ value, onChange, disabled, label }: { value: EventGroupRole; onChange: (role: EventGroupRole) => void; disabled?: boolean; label: string }) {
  return (
    <Field label={label} hideLabel className="w-40 shrink-0">
      <Dropdown value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as EventGroupRole)}>
        {ROLES.map((role) => (
          <option key={role} value={role}>
            {GROUP_ROLE_LABELS[role]}
          </option>
        ))}
      </Dropdown>
    </Field>
  );
}

/** The events in a group: their role, removing them, and adding more (docs/EVENT_GROUPS.md). */
export function GroupEventsManager(props: { organisationSlug: string; groupId: string; events: GroupEventItem[]; candidates: GroupCandidateItem[] }) {
  const { organisationSlug, groupId, events, candidates } = props;
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [adding, setAdding] = useState(events.length === 0);
  const [newRoles, setNewRoles] = useState<Record<string, EventGroupRole>>({});
  const [removeTarget, setRemoveTarget] = useState<GroupEventItem | null>(null);
  const eligible = candidates.filter((item) => item.reason == null);
  const ineligible = candidates.filter((item) => item.reason != null);
  const base = `/dashboard/${organisationSlug}`;

  function run(action: () => Promise<{ ok: true } | { ok: false; error: string }>, success: string) {
    startTransition(async () => {
      const res = await action();
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      showToast(success, "success");
      router.refresh();
    });
  }

  return (
    <Card as="section" padding="lg" aria-labelledby="group-events-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id="group-events-title" className="text-h4 text-ink">Events</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">
            Each event keeps its own places, waitlist, guest list and check-in. {GROUP_ROLE_LABELS.MAIN_ENTRY}: {GROUP_ROLE_DESCRIPTIONS.MAIN_ENTRY.toLowerCase()}. {GROUP_ROLE_LABELS.ACTIVITY}: {GROUP_ROLE_DESCRIPTIONS.ACTIVITY.toLowerCase()}.
          </p>
        </div>
        <Button variant={adding ? "secondary" : "primary"} size="sm" startIcon={adding ? <X /> : <Plus />} aria-expanded={adding} aria-controls="group-add-events" onClick={() => setAdding((open) => !open)}>
          {adding ? "Close" : "Add events"}
        </Button>
      </div>

      {events.length === 0 ? (
        <EmptyState>No events in this group yet. Add the days, workshops or talks that people can register for.</EmptyState>
      ) : (
        <ul className="flex flex-col divide-y divide-line" aria-label="Events in this group">
          {events.map((event) => (
            <li key={event.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:gap-3">
              <div className="min-w-0 flex-1">
                <Link href={`${base}/event/${event.id}`} className="font-semibold text-ink wrap-anywhere underline-offset-4 hover:underline">
                  {event.title}
                </Link>
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-ink-muted">
                  <span>{event.when}</span>
                  <Chip size="sm" tone={event.isDraft ? "warning" : "neutral"}>{event.statusLabel}</Chip>
                  {event.registrations > 0 ? <span>{event.registrations} registered</span> : null}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <RoleSelect
                  label={`Role of ${event.title}`}
                  value={event.groupRole}
                  disabled={pending}
                  onChange={(role) => run(() => setEventGroupRoleAction({ organisationSlug, groupId, eventId: event.id, role }), `“${event.title}” is now ${GROUP_ROLE_LABELS[role].toLowerCase()}`)}
                />
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={pending || event.registrations > 0}
                  title={event.registrations > 0 ? "People have registered for this event through the group, so it can't be removed." : undefined}
                  aria-label={`Remove ${event.title} from the group`}
                  onClick={() => setRemoveTarget(event)}
                >
                  Remove
                </Button>
              </div>
              {event.registrations > 0 ? <p className="text-caption text-ink-muted sm:sr-only">People have registered, so this event stays in the group.</p> : null}
            </li>
          ))}
        </ul>
      )}

      {adding ? (
        <div id="group-add-events" className="flex flex-col gap-3 rounded-xl border border-line bg-subtle p-4">
          <h3 className="text-label text-ink">Add events</h3>
          <p className="text-caption text-ink-muted">
            Upcoming one-off events that anyone with the link can register for, with no registrations or questions of their own yet.
          </p>
          {candidates.length === 0 ? (
            <p className="text-body-ui text-ink-muted">No upcoming events to add. Create the events first, then add them here.</p>
          ) : null}
          {eligible.length > 0 ? (
            <ul className="flex flex-col gap-2" aria-label="Events you can add">
              {eligible.map((item) => {
                const role = newRoles[item.id] ?? "ACTIVITY";
                return (
                  <li key={item.id} className="flex flex-col gap-2 rounded-lg border border-line bg-canvas px-3.5 py-2.5 sm:flex-row sm:items-center sm:gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-ink">{item.title}</p>
                      <p className="text-caption text-ink-muted">{item.when}</p>
                      {item.isPublished ? (
                        <p className="text-caption text-warning-fg">Published: adding it closes sign-ups on its own page. People will register through the group.</p>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <RoleSelect label={`Role for ${item.title}`} value={role} disabled={pending} onChange={(next) => setNewRoles((current) => ({ ...current, [item.id]: next }))} />
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={pending}
                        aria-label={`Add ${item.title} as ${GROUP_ROLE_LABELS[role].toLowerCase()}`}
                        onClick={() => run(() => addEventToGroupAction({ organisationSlug, groupId, eventId: item.id, role }), `Added “${item.title}”`)}
                      >
                        Add
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {ineligible.length > 0 ? (
            <details className="text-body-ui">
              <summary className="cursor-pointer text-label text-ink-muted">
                {ineligible.length} {ineligible.length === 1 ? "event can't" : "events can't"} be added
              </summary>
              <ul className="mt-2 flex flex-col gap-1.5">
                {ineligible.map((item) => (
                  <li key={item.id} className="flex flex-col rounded-lg px-3.5 py-2 text-ink-muted">
                    <span className="font-semibold">{item.title}</span>
                    <span className="text-caption">
                      {item.when} · {item.reason}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      <ConfirmationDialog
        open={Boolean(removeTarget)}
        title="Remove from group?"
        message={`Remove “${removeTarget?.title ?? "this event"}” from the group? It becomes an ordinary event again and keeps its details.`}
        confirmLabel="Remove"
        loading={pending}
        onCancel={() => setRemoveTarget(null)}
        onConfirm={() => {
          const target = removeTarget;
          setRemoveTarget(null);
          if (target) run(() => removeEventFromGroupAction({ organisationSlug, groupId, eventId: target.id }), `Removed “${target.title}”`);
        }}
      />
    </Card>
  );
}
