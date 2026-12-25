"use client";

import { useRef, useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Plus, X } from "lucide-react";
import type { ProposalLevel } from "@prisma/client";
import { submitProposalAction, updateProposalAction } from "@/app/actions/speaker-proposals";
import { focusQuestion, RegistrationQuestions, useRegistrationAnswers } from "@/components/rsvp/QuestionField";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Radio, RadioGroup } from "@/components/ui/choice";
import { Callout } from "@/components/ui/display";
import { Dropdown, Field, Input, Textarea } from "@/components/ui/field";
import {
  MAX_CO_SPEAKERS,
  PROPOSAL_ABSTRACT_MAX,
  PROPOSAL_DETAILS_MAX,
  PROPOSAL_LEVELS,
  PROPOSAL_LEVEL_LABELS,
  PROPOSAL_TITLE_MAX,
  SPEAKER_EMAIL_MAX,
  SPEAKER_NAME_MAX,
} from "@/lib/speakerCall";

export type ProposalFormat = { id: string; name: string; durationMinutes: number; description: string };

export type ProposalInitial = {
  title: string;
  formatId: string | null;
  level: ProposalLevel | null;
  abstract: string;
  details: string;
  coSpeakers: Array<{ name: string; email: string | null }>;
  answers: Record<string, unknown>;
};

type Mode =
  | { kind: "new"; orgSlug: string; eventSlug: string; viewer: { name: string; email: string } | null }
  | { kind: "token"; token: string }
  | { kind: "own"; proposalId: string };

type Props = {
  mode: Mode;
  formats: ProposalFormat[];
  fields: RegistrationFieldDefinition[];
  initial?: ProposalInitial;
  /** Called after an edit is saved (the editor closes). */
  onSaved?: () => void;
  onCancel?: () => void;
};

const EMPTY: ProposalInitial = { title: "", formatId: null, level: null, abstract: "", details: "", coSpeakers: [], answers: {} };

/**
 * The proposal form (docs/SPEAKER_CALL.md): a new proposal on the public call
 * page, or an edit through the private link or the speaker's own account.
 * The server checks everything again (lib/core/speakerCalls.ts).
 */
export function ProposalForm({ mode, formats, fields, initial = EMPTY, onSaved, onCancel }: Props) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const questions = useRegistrationAnswers(fields, initial.answers);
  const isNew = mode.kind === "new";
  const signedIn = mode.kind === "new" && mode.viewer !== null;
  const [name, setName] = useState(mode.kind === "new" ? (mode.viewer?.name ?? "") : "");
  const [email, setEmail] = useState("");
  const [title, setTitle] = useState(initial.title);
  const [formatId, setFormatId] = useState(initial.formatId ?? (formats.length === 1 ? formats[0]!.id : ""));
  const [level, setLevel] = useState<string>(initial.level ?? "");
  const [abstract, setAbstract] = useState(initial.abstract);
  const [details, setDetails] = useState(initial.details);
  const [coSpeakers, setCoSpeakers] = useState(initial.coSpeakers.map((speaker) => ({ name: speaker.name, email: speaker.email ?? "" })));
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ email: string | null } | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const problems = questions.validate();
    const first = Object.keys(problems)[0];
    if (first) {
      focusQuestion(formRef.current, first);
      return;
    }
    const proposal = {
      title,
      formatId: formatId || null,
      level: level || null,
      abstract,
      details,
      coSpeakers: coSpeakers.filter((speaker) => speaker.name.trim() || speaker.email.trim()).map((speaker) => ({ name: speaker.name, email: speaker.email })),
      answers: questions.payload(),
    };
    startTransition(async () => {
      if (mode.kind === "new") {
        const result = await submitProposalAction({ orgSlug: mode.orgSlug, eventSlug: mode.eventSlug, name, ...(signedIn ? {} : { email }), proposal });
        if (!result.ok) { setError(result.error); return; }
        setSent({ email: signedIn ? mode.viewer!.email : email.trim().toLowerCase() });
        router.refresh();
        return;
      }
      const result = await updateProposalAction(mode.kind === "token" ? { token: mode.token, proposal } : { proposalId: mode.proposalId, proposal });
      if (!result.ok) { setError(result.error); return; }
      showToast("Proposal saved", "success");
      onSaved?.();
      router.refresh();
    });
  };

  if (sent) {
    return (
      <div role="status" className="flex flex-col items-start gap-3 rounded-2xl border border-line bg-subtle p-5" data-testid="proposal-sent">
        <h3 className="flex items-center gap-2 text-h4 text-ink"><CheckCircle2 aria-hidden className="size-5 text-success-fg" /> Proposal sent</h3>
        <p className="text-body-ui text-ink-secondary">
          Thank you! We&apos;ve emailed a receipt to <strong>{sent.email}</strong>.{" "}
          {signedIn ? "Your proposal is listed on this page, where you can edit or withdraw it while the call is open." : "It has a private link to edit or withdraw your proposal while the call is open."}
        </p>
        <Button variant="secondary" size="sm" onClick={() => { setSent(null); setTitle(""); setAbstract(""); setDetails(""); setCoSpeakers([]); setLevel(""); }}>Send another proposal</Button>
      </div>
    );
  }

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4" aria-label={isNew ? "Send a proposal" : "Edit your proposal"}>
      {isNew ? (
        signedIn ? (
          <>
            <Field label="Your name" helperText="Shown to the organisers on your proposal.">
              <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={SPEAKER_NAME_MAX} autoComplete="name" required />
            </Field>
            <p className="text-body-ui text-ink-muted">The receipt goes to <strong className="text-ink">{mode.viewer!.email}</strong>.</p>
          </>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Your name">
              <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={SPEAKER_NAME_MAX} autoComplete="name" required />
            </Field>
            <Field label="Email" helperText="We send the receipt and a private link to edit your proposal here.">
              <Input type="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={SPEAKER_EMAIL_MAX} autoComplete="email" required />
            </Field>
          </div>
        )
      ) : null}
      <Field label="Title">
        <Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={PROPOSAL_TITLE_MAX} required />
      </Field>
      {formats.length > 0 ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-label text-ink">Format</legend>
          <RadioGroup value={formatId} onValueChange={setFormatId} aria-label="Format">
            {formats.map((format) => (
              <Radio key={format.id} value={format.id} label={format.durationMinutes > 0 ? `${format.name} (${format.durationMinutes} min)` : format.name} description={format.description || undefined} />
            ))}
          </RadioGroup>
        </fieldset>
      ) : null}
      <Field label="Level" optional>
        <Dropdown value={level} onChange={(event) => setLevel(event.target.value)}>
          <option value="">Not set</option>
          {PROPOSAL_LEVELS.map((value) => (
            <option key={value} value={value}>{PROPOSAL_LEVEL_LABELS[value]}</option>
          ))}
        </Dropdown>
      </Field>
      <Field label="Abstract" helperText={`What the session is about, as it could appear on the programme. Up to ${PROPOSAL_ABSTRACT_MAX.toLocaleString("en-GB")} characters.`}>
        <Textarea value={abstract} onChange={(event) => setAbstract(event.target.value)} maxLength={PROPOSAL_ABSTRACT_MAX} rows={6} required />
      </Field>
      <Field label="Notes for the reviewers" optional helperText="Anything else the organisers should know. Not shown publicly.">
        <Textarea value={details} onChange={(event) => setDetails(event.target.value)} maxLength={PROPOSAL_DETAILS_MAX} rows={4} />
      </Field>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-label text-ink">Co-speakers <span className="font-normal text-ink-muted">Optional</span></legend>
        {coSpeakers.map((speaker, index) => (
          <div key={index} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
            <Field label={`Co-speaker ${index + 1} name`}>
              <Input value={speaker.name} maxLength={SPEAKER_NAME_MAX} onChange={(event) => setCoSpeakers((rows) => rows.map((row, i) => (i === index ? { ...row, name: event.target.value } : row)))} />
            </Field>
            <Field label={`Co-speaker ${index + 1} email`} optional>
              <Input type="email" value={speaker.email} maxLength={SPEAKER_EMAIL_MAX} onChange={(event) => setCoSpeakers((rows) => rows.map((row, i) => (i === index ? { ...row, email: event.target.value } : row)))} />
            </Field>
            <Button type="button" variant="quiet" aria-label={`Remove co-speaker ${index + 1}`} onClick={() => setCoSpeakers((rows) => rows.filter((_, i) => i !== index))}><X aria-hidden className="size-4" /></Button>
          </div>
        ))}
        {coSpeakers.length < MAX_CO_SPEAKERS ? (
          <Button type="button" variant="secondary" size="sm" startIcon={<Plus />} className="self-start" onClick={() => setCoSpeakers((rows) => [...rows, { name: "", email: "" }])}>Add a co-speaker</Button>
        ) : null}
      </fieldset>
      <RegistrationQuestions controller={questions} />
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={pending}>{isNew ? "Send proposal" : "Save changes"}</Button>
        {onCancel ? <Button type="button" variant="quiet" onClick={onCancel}>Cancel</Button> : null}
      </div>
    </form>
  );
}
