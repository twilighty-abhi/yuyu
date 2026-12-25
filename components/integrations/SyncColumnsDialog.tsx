"use client";

import { useEffect, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { CheckboxCard, CheckboxField } from "@/components/ui/choice";
import { Callout } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Dropdown } from "@/components/ui/select";
import { Field } from "@/components/ui/field";
import { loadIntegrationColumnOptionsAction } from "@/app/actions/integrations";
import type { SyncColumnOption } from "@/lib/integrations/columns";

export type SyncEventChoice = { id: string; title: string; dateLabel: string };

export type SyncColumnsSubmit = { eventId: string; columns: string[]; acknowledged: boolean };

/**
 * Add a sync (choose an event, its columns and acknowledge where the data
 * goes) or edit a sync's columns. Nothing is ticked by default: every column
 * that leaves Yuyu is chosen explicitly.
 */
export function SyncColumnsDialog(props: {
  open: boolean;
  mode: "create" | "edit";
  organisationSlug: string;
  providerLabel: string;
  targetNoun: string;
  events: SyncEventChoice[];
  /** Edit mode: the sync's event and current columns. */
  initial?: { eventId: string; eventTitle: string; columns: string[] };
  pending: boolean;
  error: string | null;
  onSubmit: (values: SyncColumnsSubmit) => void;
  onClose: () => void;
}) {
  const [eventId, setEventId] = useState(props.initial?.eventId ?? "");
  const [options, setOptions] = useState<SyncColumnOption[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [columns, setColumns] = useState<string[]>(props.initial?.columns ?? []);
  const [acknowledged, setAcknowledged] = useState(false);
  const [loading, startLoading] = useTransition();

  useEffect(() => {
    if (!props.open || !eventId) return;
    let current = true;
    startLoading(async () => {
      const result = await loadIntegrationColumnOptionsAction({ organisationSlug: props.organisationSlug, eventId });
      if (!current) return;
      if (!result.ok) {
        setOptions(null);
        setLoadError(result.error);
        return;
      }
      const loaded = result.data?.options ?? [];
      setLoadError(null);
      setOptions(loaded);
      // Keep only what this event still offers.
      setColumns((chosen) => chosen.filter((key) => loaded.some((option) => option.key === key)));
    });
    return () => {
      current = false;
    };
  }, [props.open, props.organisationSlug, eventId]);

  const fixed = options?.filter((option) => option.kind === "fixed") ?? [];
  const answers = options?.filter((option) => option.kind === "answer") ?? [];
  const toggle = (key: string, checked: boolean) => setColumns((current) => (checked ? [...current, key] : current.filter((item) => item !== key)));
  const canSubmit = Boolean(eventId) && columns.length > 0 && (props.mode === "edit" || acknowledged) && !loading;

  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!next && !props.pending) props.onClose(); }}>
      <DialogContent size="md">
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) props.onSubmit({ eventId, columns, acknowledged });
          }}
        >
          <DialogHeader
            title={props.mode === "create" ? `Add a ${props.providerLabel} sync` : "Edit columns"}
            description={
              props.mode === "create"
                ? `Yuyu creates a ${props.targetNoun} for the event and keeps it up to date with its registrations.`
                : `Changing columns rewrites the whole ${props.targetNoun} on the next sync.`
            }
          />
          <DialogBody className="flex flex-col gap-5">
            {props.mode === "create" ? (
              <Field label="Event" required>
                <Dropdown value={eventId} onChange={(event) => setEventId(event.target.value)}>
                  <option value="" disabled>
                    Choose an event
                  </option>
                  {props.events.map((event) => (
                    <option key={event.id} value={event.id}>
                      {event.title} · {event.dateLabel}
                    </option>
                  ))}
                </Dropdown>
              </Field>
            ) : (
              <p className="text-body-ui text-ink-secondary">{props.initial?.eventTitle}</p>
            )}
            {loadError ? <Callout tone="danger" role="alert">{loadError}</Callout> : null}
            {eventId && options ? (
              <fieldset className="flex flex-col gap-2" aria-busy={loading}>
                <legend className="mb-2 text-label text-ink">Columns to copy</legend>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {fixed.map((option) => (
                    <CheckboxCard key={option.key} label={option.label} checked={columns.includes(option.key)} onCheckedChange={(checked) => toggle(option.key, checked === true)} />
                  ))}
                </div>
                {answers.length > 0 ? (
                  <>
                    <p className="mt-3 text-label text-ink">Registration answers</p>
                    <p className="text-caption text-ink-muted">What guests typed. Tick only the answers the {props.targetNoun} needs.</p>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      {answers.map((option) => (
                        <CheckboxCard key={option.key} label={option.label} checked={columns.includes(option.key)} onCheckedChange={(checked) => toggle(option.key, checked === true)} />
                      ))}
                    </div>
                  </>
                ) : null}
                <p className="text-caption text-ink-muted">Ticket and check-in links are never copied.</p>
              </fieldset>
            ) : null}
            {props.mode === "create" ? (
              <Callout tone="warning">
                <span className="flex flex-col gap-3">
                  <span>
                    The {props.targetNoun} is outside Yuyu. Yuyu removes a cancelled or removed guest&apos;s row on the next sync, but its
                    retention settings and account deletion don&apos;t reach copies, downloads or version history in {props.providerLabel}.
                    Disconnecting stops syncing and leaves the {props.targetNoun} where it is.
                  </span>
                  <CheckboxField
                    label={`I understand that guests' details in the ${props.targetNoun} are outside Yuyu's retention and deletion.`}
                    checked={acknowledged}
                    onCheckedChange={(checked) => setAcknowledged(checked === true)}
                  />
                </span>
              </Callout>
            ) : null}
            {props.error ? <Callout tone="danger" role="alert">{props.error}</Callout> : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={props.onClose} disabled={props.pending}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={props.pending} disabled={!canSubmit}>
              {props.mode === "create" ? "Start syncing" : "Save columns"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
