"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { deleteSponsorDeliverable, saveSponsorDeliverable } from "@/app/actions/sponsor-portal";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button, IconButton } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { Card, CardHeader, Chip } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/field";
import {
  SPONSOR_DELIVERABLES_MAX,
  SPONSOR_DELIVERABLE_DESCRIPTION_MAX,
  SPONSOR_DELIVERABLE_TITLE_MAX,
  SPONSOR_TIERS,
  SPONSOR_TIER_LABELS,
  formatDueOn,
  type SponsorTierValue,
} from "@/lib/sponsorPortal";
import type { SponsorDeliverableRow } from "@/lib/eventDashboard/sponsorPortal";

type Draft = { id?: string; title: string; description: string; dueOn: string; requiresFile: boolean; tiers: SponsorTierValue[] };

const EMPTY: Draft = { title: "", description: "", dueOn: "", requiresFile: false, tiers: [] };

/**
 * Event page · Sponsors → Deliverables: the event's checklist for sponsors
 * (docs/SPONSOR_PORTAL.md), for example "Banner logo, vector, by 10
 * January". Each item can apply to every sponsor or only some tiers, and can
 * ask for a file. The server re-checks MANAGE_SPONSORS on every change.
 */
export function SponsorDeliverablesCard({ organisationSlug, eventId, deliverables }: { organisationSlug: string; eventId: string; deliverables: SponsorDeliverableRow[] }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<SponsorDeliverableRow | null>(null);

  function save() {
    if (!draft) return;
    startTransition(async () => {
      const result = await saveSponsorDeliverable({ organisationSlug, eventId, ...draft });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(draft.id ? "Deliverable saved" : "Deliverable added", "success");
      setDraft(null);
      router.refresh();
    });
  }

  function remove(row: SponsorDeliverableRow) {
    startTransition(async () => {
      const result = await deleteSponsorDeliverable({ organisationSlug, eventId, deliverableId: row.id });
      setRemoving(null);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast("Deliverable removed", "success");
      router.refresh();
    });
  }

  const toggleTier = (tier: SponsorTierValue, on: boolean) =>
    setDraft((current) => (current ? { ...current, tiers: on ? SPONSOR_TIERS.filter((value) => value === tier || current.tiers.includes(value)) : current.tiers.filter((value) => value !== tier) } : current));

  return (
    <Card as="section" aria-labelledby="sponsor-deliverables-title" aria-busy={pending || undefined}>
      <CardHeader
        title={<span id="sponsor-deliverables-title">Deliverables</span>}
        titleAs="h3"
        description="What sponsors need to send you. They see the list in their portal and send each item there."
        action={
          <Button size="sm" variant="secondary" startIcon={<Plus />} onClick={() => setDraft({ ...EMPTY })} disabled={deliverables.length >= SPONSOR_DELIVERABLES_MAX}>
            Add deliverable
          </Button>
        }
      />
      {deliverables.length === 0 ? (
        <p className="text-body-ui text-ink-muted">No deliverables yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {deliverables.map((row) => (
            <li key={row.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-label wrap-anywhere text-ink">{row.title}</span>
                <span className="flex flex-wrap gap-1.5">
                  {row.dueOn ? <Chip size="sm">Due {formatDueOn(row.dueOn)}</Chip> : null}
                  {row.requiresFile ? <Chip size="sm" tone="outline">File needed</Chip> : null}
                  <Chip size="sm" tone="outline">{row.tiers.length === 0 ? "All sponsors" : row.tiers.map((tier) => SPONSOR_TIER_LABELS[tier as SponsorTierValue]).join(", ")}</Chip>
                </span>
              </div>
              <span className="flex gap-1">
                <IconButton label={`Edit ${row.title}`} onClick={() => setDraft({ id: row.id, title: row.title, description: row.description, dueOn: row.dueOn ?? "", requiresFile: row.requiresFile, tiers: row.tiers as SponsorTierValue[] })}>
                  <Pencil />
                </IconButton>
                <IconButton label={`Remove ${row.title}`} onClick={() => setRemoving(row)}>
                  <Trash2 />
                </IconButton>
              </span>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={draft !== null} onOpenChange={(open) => (!open && !pending ? setDraft(null) : undefined)}>
        <DialogContent size="md">
          <DialogHeader title={draft?.id ? "Edit deliverable" : "Add deliverable"} description="Sponsors see the name, details and due date in their portal." />
          {draft ? (
            <DialogBody className="flex flex-col gap-4">
              <Field label="Name" required>
                <Input value={draft.title} maxLength={SPONSOR_DELIVERABLE_TITLE_MAX} placeholder="Banner logo, vector" onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
              </Field>
              <Field label="Details" optional>
                <Textarea rows={3} value={draft.description} maxLength={SPONSOR_DELIVERABLE_DESCRIPTION_MAX} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
              </Field>
              <Field label="Due date" optional helperText="A day in the event's time zone.">
                <Input type="date" value={draft.dueOn} onChange={(event) => setDraft({ ...draft, dueOn: event.target.value })} />
              </Field>
              <CheckboxField checked={draft.requiresFile} onCheckedChange={(checked) => setDraft({ ...draft, requiresFile: checked === true })} label="Ask for a file" description="Sponsors must attach a file to send this item (PDF, AI, EPS, SVG, images or ZIP, up to 5 MB)." />
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1 text-label text-ink">Which sponsors</legend>
                <p className="text-caption text-ink-muted">Leave every tier unticked to ask all sponsors.</p>
                {SPONSOR_TIERS.map((tier) => (
                  <CheckboxField key={tier} checked={draft.tiers.includes(tier)} onCheckedChange={(checked) => toggleTier(tier, checked === true)} label={SPONSOR_TIER_LABELS[tier]} />
                ))}
              </fieldset>
            </DialogBody>
          ) : null}
          <DialogFooter>
            <Button variant="quiet" onClick={() => setDraft(null)} disabled={pending}>
              Cancel
            </Button>
            <Button onClick={save} loading={pending}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        open={removing !== null}
        title="Remove this deliverable?"
        message="It disappears from every sponsor's portal, and any files sponsors sent for it are deleted."
        confirmLabel="Remove"
        destructive
        loading={pending}
        onCancel={() => setRemoving(null)}
        onConfirm={() => removing && remove(removing)}
      />
    </Card>
  );
}
