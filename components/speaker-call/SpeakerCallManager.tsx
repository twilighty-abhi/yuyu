"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, Copy, ExternalLink, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { SpeakerCallStatus } from "@prisma/client";
import {
  removeSpeakerCallFormatAction,
  reorderSpeakerCallFormatsAction,
  restoreSpeakerCallFormatAction,
  saveSpeakerCallFormatAction,
  saveSpeakerCallSettingsAction,
  setSpeakerCallStatusAction,
} from "@/app/actions/speaker-call";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button, buttonClasses } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/choice";
import { Callout, Card, CardHeader, Chip, StatTile } from "@/components/ui/display";
import { Field, Input, Textarea } from "@/components/ui/field";
import { zonedDatetimeLocalValue, zonedInputToIso } from "@/lib/timeZone";
import {
  CALL_INTRO_MAX,
  FORMAT_DESCRIPTION_MAX,
  FORMAT_DURATION_MAX,
  FORMAT_NAME_MAX,
  PROPOSALS_PER_PERSON_MAX,
  type CallPhase,
} from "@/lib/speakerCall";

export type ManagerFormat = { id: string; name: string; durationMinutes: number; description: string; archived: boolean; proposals: number };

type Props = {
  organisationSlug: string;
  eventId: string;
  timeZone: string;
  /** Absolute address of the public call page. */
  publicUrl: string;
  /** The event page is live and released, so the call page can be reached. */
  eventPageLive: boolean;
  call: {
    status: SpeakerCallStatus;
    phase: CallPhase;
    opensAt: string | null;
    closesAt: string | null;
    intro: string;
    anonymousReview: boolean;
    maxProposalsPerPerson: number;
    formats: ManagerFormat[];
    submitted: number;
    withdrawn: number;
    total: number;
  };
};

const PHASE_CHIP: Record<CallPhase, { label: string; tone: "neutral" | "success" | "warning" | "outline" }> = {
  draft: { label: "Draft", tone: "outline" },
  upcoming: { label: "Opens later", tone: "warning" },
  open: { label: "Taking proposals", tone: "success" },
  closed: { label: "Closed", tone: "neutral" },
};

/**
 * Organiser controls for an event's call for speakers (docs/SPEAKER_CALL.md):
 * status, settings and formats. Questions use the shared question builder
 * below it. Every action is checked again on the server (`events.manage`).
 */
export function SpeakerCallManager({ organisationSlug, eventId, timeZone, publicUrl, eventPageLive, call }: Props) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const target = { organisationSlug, eventId };
  const [confirmDraft, setConfirmDraft] = useState(false);

  const setStatus = (status: SpeakerCallStatus) => {
    setConfirmDraft(false);
    startTransition(async () => {
      const result = await setSpeakerCallStatusAction({ ...target, status });
      if (!result.ok) { showToast(result.error, "error"); return; }
      showToast(status === "OPEN" ? "The call is open" : status === "CLOSED" ? "The call is closed" : "The call is a draft again", "success");
      router.refresh();
    });
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(publicUrl);
      showToast("Link copied", "success");
    } catch {
      showToast("Couldn't copy. Select the link and copy it instead.", "error");
    }
  };

  const chip = PHASE_CHIP[call.phase];
  return (
    <div className="flex flex-col gap-6">
      <Card as="section" aria-labelledby="speaker-call-status">
        <CardHeader
          titleAs="h2"
          title={<span id="speaker-call-status" className="flex flex-wrap items-center gap-2">Call status <Chip tone={chip.tone} size="sm">{chip.label}</Chip></span>}
          description={
            call.status === "DRAFT"
              ? "Only you can see the call page while it's a draft. Open it when your formats and questions are ready."
              : call.phase === "upcoming"
                ? "The call page shows when proposals open."
                : call.phase === "open"
                  ? "Anyone who can see your event page can send a proposal."
                  : "The call page says the call is closed. Speakers can still withdraw a proposal."
          }
        />
        <div className="mt-4 flex flex-col gap-4">
          {!eventPageLive && call.status !== "DRAFT" ? (
            <Callout tone="warning" title="Your event page isn't live yet">
              The call page follows the event page, so speakers can reach it once the event is live and its page is released.
            </Callout>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-3">
            <StatTile label="Proposals" value={call.submitted} hint="Submitted and waiting" />
            <StatTile label="Withdrawn" value={call.withdrawn} />
            <StatTile label="All proposals" value={call.total} />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-label text-ink">Call page</span>
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-lg border border-line bg-subtle px-3 py-2 text-sm text-ink" data-testid="speaker-call-url">{publicUrl}</code>
              <Button variant="secondary" size="sm" startIcon={<Copy />} onClick={copyLink}>Copy link</Button>
              <a href={publicUrl} target="_blank" rel="noreferrer" className={buttonClasses({ variant: "secondary", size: "sm" })}>
                <ExternalLink aria-hidden className="size-4" />
                {call.status === "DRAFT" ? "Preview" : "Open"}
              </a>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {call.status !== "OPEN" ? (
              <Button loading={pending} onClick={() => setStatus("OPEN")}>{call.status === "CLOSED" ? "Reopen the call" : "Open the call"}</Button>
            ) : (
              <Button variant="secondary" loading={pending} onClick={() => setStatus("CLOSED")}>Close the call</Button>
            )}
            {call.status !== "DRAFT" && call.total === 0 ? (
              <Button variant="quiet" disabled={pending} onClick={() => setConfirmDraft(true)}>Back to draft</Button>
            ) : null}
          </div>
        </div>
      </Card>

      <SettingsCard target={target} timeZone={timeZone} call={call} />
      <FormatsCard target={target} formats={call.formats} />

      <ConfirmationDialog
        open={confirmDraft}
        title="Back to draft?"
        message="The call page will be hidden from everyone but your organisers until you open it again."
        confirmLabel="Back to draft"
        loading={pending}
        onCancel={() => setConfirmDraft(false)}
        onConfirm={() => setStatus("DRAFT")}
      />
    </div>
  );
}

type Target = { organisationSlug: string; eventId: string };

function SettingsCard({ target, timeZone, call }: { target: Target; timeZone: string; call: Props["call"] }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const local = (iso: string | null) => (iso ? zonedDatetimeLocalValue(new Date(iso), timeZone) : "");
  const [intro, setIntro] = useState(call.intro);
  const [opensAt, setOpensAt] = useState(local(call.opensAt));
  const [closesAt, setClosesAt] = useState(local(call.closesAt));
  const [maxProposals, setMaxProposals] = useState(String(call.maxProposalsPerPerson));
  const [anonymousReview, setAnonymousReview] = useState(call.anonymousReview);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const save = (event: FormEvent) => {
    event.preventDefault();
    const opensIso = opensAt ? zonedInputToIso(opensAt, timeZone) : "";
    const closesIso = closesAt ? zonedInputToIso(closesAt, timeZone) : "";
    const local: Record<string, string> = {};
    if (opensIso === null) local.opensAt = "Enter a valid date and time.";
    if (closesIso === null) local.closesAt = "Enter a valid date and time.";
    setErrors(local);
    if (Object.keys(local).length > 0) return;
    startTransition(async () => {
      const result = await saveSpeakerCallSettingsAction({ ...target, settings: { intro, opensAt: opensIso, closesAt: closesIso, maxProposalsPerPerson: maxProposals, anonymousReview } });
      if (!result.ok) {
        setErrors(Object.fromEntries(Object.entries(result.fieldErrors ?? {}).map(([key, messages]) => [key, messages[0] ?? ""])));
        showToast(result.error, "error");
        return;
      }
      showToast("Settings saved", "success");
      router.refresh();
    });
  };

  return (
    <Card as="section" aria-labelledby="speaker-call-settings">
      <CardHeader titleAs="h2" title={<span id="speaker-call-settings">Settings</span>} description={`Times are in the event's time zone (${timeZone}).`} />
      <form onSubmit={save} className="mt-4 flex flex-col gap-4" noValidate>
        <Field label="Introduction" optional helperText={`Shown above the form: what you're looking for, topics, who can speak. Up to ${CALL_INTRO_MAX.toLocaleString("en-GB")} characters.`} error={errors.intro}>
          <Textarea value={intro} onChange={(event) => setIntro(event.target.value)} maxLength={CALL_INTRO_MAX} rows={6} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Opens" optional helperText="Leave empty to take proposals as soon as you open the call." error={errors.opensAt}>
            <Input type="datetime-local" value={opensAt} onChange={(event) => setOpensAt(event.target.value)} />
          </Field>
          <Field label="Closes" optional helperText="Leave empty to close it by hand." error={errors.closesAt}>
            <Input type="datetime-local" value={closesAt} onChange={(event) => setClosesAt(event.target.value)} />
          </Field>
        </div>
        <Field label="Proposals per person" helperText="Withdrawn proposals don't count." error={errors.maxProposalsPerPerson}>
          <Input type="number" inputMode="numeric" min={1} max={PROPOSALS_PER_PERSON_MAX} value={maxProposals} onChange={(event) => setMaxProposals(event.target.value)} className="max-w-32" />
        </Field>
        <CheckboxField
          checked={anonymousReview}
          onCheckedChange={(value) => setAnonymousReview(value === true)}
          label="Anonymous review"
          description="Hide speakers' names from reviewers when proposals are reviewed."
        />
        <div>
          <Button type="submit" loading={pending}>Save settings</Button>
        </div>
      </form>
    </Card>
  );
}

type FormatDraft = { id: string | null; name: string; durationMinutes: string; description: string };

function FormatsCard({ target, formats }: { target: Target; formats: ManagerFormat[] }) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState<FormatDraft | null>(null);
  const active = formats.filter((format) => !format.archived);
  const archived = formats.filter((format) => format.archived);

  const run = (work: () => Promise<{ ok: boolean; error?: string }>, success: string, after?: () => void) => {
    startTransition(async () => {
      const result = await work();
      if (!result.ok) { showToast(result.error ?? "Something went wrong.", "error"); return; }
      showToast(success, "success");
      after?.();
      router.refresh();
    });
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const format = { name: draft.name, durationMinutes: draft.durationMinutes, description: draft.description };
    run(() => saveSpeakerCallFormatAction({ ...target, ...(draft.id ? { formatId: draft.id } : {}), format }), "Format saved", () => setDraft(null));
  };

  const move = (index: number, delta: number) => {
    const ids = formats.map((format) => format.id);
    const from = formats.indexOf(active[index]!);
    const to = formats.indexOf(active[index + delta]!);
    [ids[from], ids[to]] = [ids[to]!, ids[from]!];
    run(() => reorderSpeakerCallFormatsAction({ ...target, ids }), "Order saved");
  };

  const editor = draft ? (
    <form onSubmit={save} className="flex flex-col gap-3 rounded-xl border border-line bg-subtle p-4" aria-label={draft.id ? "Edit format" : "New format"}>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
        <Field label="Name">
          <Input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} maxLength={FORMAT_NAME_MAX} required />
        </Field>
        <Field label="Length in minutes">
          <Input type="number" inputMode="numeric" min={1} max={FORMAT_DURATION_MAX} value={draft.durationMinutes} onChange={(event) => setDraft({ ...draft, durationMinutes: event.target.value })} required />
        </Field>
      </div>
      <Field label="Description" optional>
        <Input value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} maxLength={FORMAT_DESCRIPTION_MAX} />
      </Field>
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={pending}>Save format</Button>
        <Button type="button" size="sm" variant="quiet" onClick={() => setDraft(null)}>Cancel</Button>
      </div>
    </form>
  ) : null;

  return (
    <Card as="section" aria-labelledby="speaker-call-formats">
      <CardHeader
        titleAs="h2"
        title={<span id="speaker-call-formats">Formats</span>}
        description="Speakers choose one for each proposal. A format a proposal already uses is archived instead of deleted."
        action={draft ? null : <Button size="sm" variant="secondary" startIcon={<Plus />} onClick={() => setDraft({ id: null, name: "", durationMinutes: "30", description: "" })}>Add format</Button>}
      />
      <div className="mt-4 flex flex-col gap-2">
        {draft && !draft.id ? editor : null}
        {active.length === 0 ? <p className="text-body-ui text-ink-muted">No formats yet. Add one before opening the call.</p> : null}
        <ul className="flex flex-col gap-2">
          {active.map((format, index) => (
            <li key={format.id}>
              {draft?.id === format.id ? editor : (
                <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-canvas px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-label text-ink">{format.name} <span className="font-normal text-ink-muted">· {format.durationMinutes} min</span></p>
                    {format.description ? <p className="text-caption text-ink-muted">{format.description}</p> : null}
                    {format.proposals > 0 ? <p className="text-caption text-ink-muted">{format.proposals === 1 ? "1 proposal" : `${format.proposals} proposals`}</p> : null}
                  </div>
                  <div className="flex items-center gap-1">
                    <Button size="sm" variant="quiet" aria-label={`Move ${format.name} up`} disabled={pending || index === 0} onClick={() => move(index, -1)}><ArrowUp aria-hidden className="size-4" /></Button>
                    <Button size="sm" variant="quiet" aria-label={`Move ${format.name} down`} disabled={pending || index === active.length - 1} onClick={() => move(index, 1)}><ArrowDown aria-hidden className="size-4" /></Button>
                    <Button size="sm" variant="quiet" aria-label={`Edit ${format.name}`} disabled={pending} onClick={() => setDraft({ id: format.id, name: format.name, durationMinutes: String(format.durationMinutes), description: format.description })}><Pencil aria-hidden className="size-4" /></Button>
                    <Button size="sm" variant="quiet" aria-label={`Remove ${format.name}`} disabled={pending} onClick={() => run(() => removeSpeakerCallFormatAction({ ...target, formatId: format.id }), format.proposals > 0 ? "Format archived" : "Format removed")}><Trash2 aria-hidden className="size-4" /></Button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
        {archived.length > 0 ? (
          <div className="mt-2 flex flex-col gap-2">
            <h3 className="text-label text-ink-muted">Archived</h3>
            <ul className="flex flex-col gap-2">
              {archived.map((format) => (
                <li key={format.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-line px-3.5 py-2.5">
                  <p className="min-w-0 flex-1 text-body-ui text-ink-muted">{format.name} · {format.durationMinutes} min · {format.proposals === 1 ? "1 proposal" : `${format.proposals} proposals`}</p>
                  <Button size="sm" variant="quiet" startIcon={<RotateCcw />} disabled={pending} onClick={() => run(() => restoreSpeakerCallFormatAction({ ...target, formatId: format.id }), "Format restored")}>Restore</Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
