"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Paperclip, Send } from "lucide-react";
import { submitSponsorDeliverable } from "@/app/actions/sponsor-portal";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Callout, Chip, type ChipTone } from "@/components/ui/display";
import { Field, Input, Textarea } from "@/components/ui/field";
import {
  DELIVERABLE_STATE_LABELS,
  SPONSOR_FILE_ACCEPT,
  SPONSOR_FILE_ACCEPT_LABEL,
  SPONSOR_NOTE_MAX,
  deliverableOverdue,
  formatDueOn,
  formatFileSize,
  todayKeyIn,
  type DeliverableState,
} from "@/lib/sponsorPortal";

export type PortalDeliverable = {
  id: string;
  title: string;
  description: string;
  dueOn: string | null;
  requiresFile: boolean;
  state: DeliverableState;
  note: string;
  reviewNote: string;
  file: { name: string; size: number } | null;
  submittedAt: string | null;
};

const STATE_TONES: Record<DeliverableState, ChipTone> = { not_started: "neutral", submitted: "accent", changes_requested: "warning", accepted: "success" };

/** One checklist item in the portal: its state, the organisers' note, and the form to send it. */
export function SponsorDeliverableItem({ token, timeZone, item }: { token: string; timeZone: string; item: PortalDeliverable }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const [open, setOpen] = useState(item.state === "not_started" || item.state === "changes_requested");
  const [note, setNote] = useState(item.note);
  const fileInput = useRef<HTMLInputElement>(null);
  const overdue = deliverableOverdue(item.dueOn, item.state, todayKeyIn(timeZone));
  const headingId = `deliverable-${item.id}`;

  function send(formData: FormData) {
    startTransition(async () => {
      formData.set("token", token);
      formData.set("deliverableId", item.id);
      const result = await submitSponsorDeliverable(formData);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast("Sent to the organisers", "success");
      if (fileInput.current) fileInput.current.value = "";
      setOpen(false);
      router.refresh();
    });
  }

  return (
    <article aria-labelledby={headingId} className="flex flex-col gap-3 rounded-lg border border-line p-4" aria-busy={busy || undefined}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <h3 id={headingId} className="text-h4 wrap-anywhere text-ink">{item.title}</h3>
          {item.dueOn ? <p className={overdue ? "text-caption font-semibold text-danger-fg" : "text-caption text-ink-muted"}>{overdue ? "Overdue: was due" : "Due"} {formatDueOn(item.dueOn)}</p> : null}
        </div>
        <Chip size="sm" tone={STATE_TONES[item.state]}>{DELIVERABLE_STATE_LABELS[item.state]}</Chip>
      </div>
      {item.description ? <p className="whitespace-pre-line text-body-ui text-ink-secondary">{item.description}</p> : null}
      {item.state === "changes_requested" ? (
        <Callout tone="warning" title="The organisers asked for changes">{item.reviewNote || "Please send it again."}</Callout>
      ) : null}
      {item.state === "accepted" && item.reviewNote ? <Callout tone="success">{item.reviewNote}</Callout> : null}
      {item.file ? (
        <p className="flex items-center gap-1.5 text-caption text-ink-muted">
          <Paperclip aria-hidden className="size-3.5" />
          You sent {item.file.name} ({formatFileSize(item.file.size)})
        </p>
      ) : null}
      {open ? (
        <form action={send} className="flex flex-col gap-3">
          <Field label={item.requiresFile ? "File" : "File (optional)"} helperText={SPONSOR_FILE_ACCEPT_LABEL}>
            <Input ref={fileInput} type="file" name="file" accept={SPONSOR_FILE_ACCEPT} />
          </Field>
          <Field label="Note for the organisers" optional>
            <Textarea name="note" rows={2} maxLength={SPONSOR_NOTE_MAX} value={note} onChange={(event) => setNote(event.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" startIcon={<Send />} loading={busy}>
              {item.state === "not_started" ? "Send" : "Send again"}
            </Button>
            {item.state !== "not_started" && item.state !== "changes_requested" ? (
              <Button type="button" size="sm" variant="quiet" onClick={() => setOpen(false)} disabled={busy}>
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
      ) : (
        <Button type="button" size="sm" variant="secondary" className="self-start" onClick={() => setOpen(true)}>
          Send again
        </Button>
      )}
    </article>
  );
}
