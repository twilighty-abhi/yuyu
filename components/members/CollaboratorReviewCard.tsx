"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle } from "lucide-react";
import { confirmEventCollaborator, revokeEventCollaborator } from "@/app/actions/event-collaborators";
import { permissionChipLabels } from "@/components/event-dashboard/settings/helpers";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { useActionErrorToast } from "@/components/auth/useActionErrorToast";
import { HelpLink } from "@/components/help/HelpLink";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";

export type CollaboratorReviewRow = {
  id: string;
  eventId: string | null;
  eventSeriesId: string | null;
  /** The event's or series' title. */
  title: string;
  name: string | null;
  email: string | null;
  permissions: string[];
};

/**
 * Co-organiser access given by someone who no longer manages co-organisers
 * here (docs/PERMISSIONS.md, "When a member loses access"). Nothing was
 * removed automatically: an owner or admin keeps or removes each one. Shown
 * only to members holding `events.collaborators`; the server re-checks both
 * actions.
 */
export function CollaboratorReviewCard({ organisationSlug, rows }: { organisationSlug: string; rows: CollaboratorReviewRow[] }) {
  const [pending, startTransition] = useTransition();
  const [removeTarget, setRemoveTarget] = useState<CollaboratorReviewRow | null>(null);
  const { showToast } = useToast();
  const showActionError = useActionErrorToast();
  const router = useRouter();
  if (rows.length === 0) return null;

  const target = (row: CollaboratorReviewRow) => ({
    organisationSlug,
    collaboratorId: row.id,
    ...(row.eventId ? { eventId: row.eventId } : { eventSeriesId: row.eventSeriesId ?? undefined }),
  });
  const keep = (row: CollaboratorReviewRow) =>
    startTransition(async () => {
      const result = await confirmEventCollaborator(target(row));
      if (!result.ok) return showToast(result.error, "error");
      showToast("Co-organiser access kept", "success");
      router.refresh();
    });
  const remove = (row: CollaboratorReviewRow) =>
    startTransition(async () => {
      const result = await revokeEventCollaborator(target(row));
      if (!result.ok) return showActionError(result);
      setRemoveTarget(null);
      showToast("Co-organiser access removed", "success");
      router.refresh();
    });
  const display = (row: CollaboratorReviewRow) => row.name || row.email || "Co-organiser";

  return (
    <section aria-labelledby="collaborator-review-title" className="flex flex-col gap-3 rounded-2xl border border-line bg-warning-bg p-5 text-warning-fg">
      <div className="flex items-start gap-3">
        <AlertTriangle aria-hidden className="mt-0.5 size-5 shrink-0" />
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <h2 id="collaborator-review-title" className="text-label">
              {rows.length === 1 ? "1 co-organiser needs a review" : `${rows.length} co-organisers need a review`}
            </h2>
            <HelpLink article="organisations/co-organisers" />
          </div>
          <p className="mt-0.5 text-body-ui opacity-90">
            The person who invited them was removed, left, or no longer manages co-organisers here. Their access to your events was not changed. Keep it if you still want them to help, or remove it.
          </p>
        </div>
      </div>
      <ul className="flex flex-col gap-2">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-canvas px-3.5 py-3 text-ink">
            <div className="min-w-0 flex-[1_1_200px]">
              <p className="truncate font-bold" title={display(row)}>{display(row)}</p>
              <p className="truncate text-[13px] text-ink-muted" title={row.title}>
                {row.name && row.email ? `${row.email} · ` : ""}
                {row.eventId ? "Event" : "Series"}: {row.title}
              </p>
            </div>
            <ul aria-label="Permissions" className="flex flex-wrap gap-1.5">
              {permissionChipLabels(row.permissions).map((label) => (
                <li key={label}><Chip size="sm">{label}</Chip></li>
              ))}
            </ul>
            <div className="flex shrink-0 gap-1">
              <Button size="sm" variant="secondary" aria-label={`Keep access for ${display(row)} on ${row.title}`} onClick={() => keep(row)} disabled={pending}>
                Keep access
              </Button>
              <Button size="sm" variant="dangerQuiet" aria-label={`Remove access for ${display(row)} on ${row.title}`} onClick={() => setRemoveTarget(row)} disabled={pending}>
                Remove access
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <ConfirmationDialog
        open={Boolean(removeTarget)}
        title="Remove co-organiser?"
        message={`${removeTarget ? display(removeTarget) : "This co-organiser"} will immediately lose access to ${removeTarget?.title || "this event"}.`}
        confirmLabel="Remove access"
        loading={pending}
        onCancel={() => setRemoveTarget(null)}
        onConfirm={() => removeTarget && remove(removeTarget)}
      />
    </section>
  );
}
