"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Pencil, Undo2, X } from "lucide-react";
import type { SpeakerProposalStatus } from "@prisma/client";
import { respondToProposalAction } from "@/app/actions/proposal-decisions";
import { withdrawProposalAction } from "@/app/actions/speaker-proposals";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { SPEAKER_STATUS_NOTES } from "@/lib/proposalDecisions";
import { PROPOSAL_LEVEL_LABELS, PROPOSAL_STATUS_LABELS } from "@/lib/speakerCall";
import { ProposalForm, type ProposalFormat, type ProposalInitial } from "./ProposalForm";

export type ProposalCardData = ProposalInitial & {
  id: string;
  status: SpeakerProposalStatus;
  formatName: string | null;
  /** Already formatted in the event's time zone. */
  submittedLabel: string | null;
};

type Props = {
  /** The capability behind edits: the private link, or the signed-in account. */
  handle: { kind: "token"; token: string } | { kind: "own" };
  proposal: ProposalCardData;
  formats: ProposalFormat[];
  fields: RegistrationFieldDefinition[];
  canEdit: boolean;
  canWithdraw: boolean;
  /** Accepted and emailed, not answered yet: Confirm and Decline (docs/SPEAKER_CALL.md, "Decisions"). */
  canRespond?: boolean;
};

/** One proposal as its speaker sees it, with Edit and Withdraw (docs/SPEAKER_CALL.md). */
export function ProposalCard({ handle, proposal, formats, fields, canEdit, canWithdraw, canRespond = false }: Props) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [confirmDecline, setConfirmDecline] = useState(false);

  const respond = (response: "CONFIRM" | "DECLINE") => {
    setConfirmDecline(false);
    startTransition(async () => {
      const result = await respondToProposalAction(handle.kind === "token" ? { token: handle.token, response } : { proposalId: proposal.id, response });
      if (!result.ok) { showToast(result.error, "error"); return; }
      showToast(response === "CONFIRM" ? "Thank you. You're confirmed." : "The organisers know you can't speak.", "success");
      router.refresh();
    });
  };

  const withdraw = () => {
    setConfirm(false);
    startTransition(async () => {
      const result = await withdrawProposalAction(handle.kind === "token" ? { token: handle.token } : { proposalId: proposal.id });
      if (!result.ok) { showToast(result.error, "error"); return; }
      showToast("Proposal withdrawn", "success");
      router.refresh();
    });
  };

  const fieldByKey = new Map(fields.map((field) => [field.key, field]));
  const answerLines = Object.entries(proposal.answers).flatMap(([key, value]) => {
    const field = fieldByKey.get(key);
    if (!field) return [];
    const text = Array.isArray(value) ? value.join(", ") : typeof value === "boolean" ? (value ? "Yes" : "No") : String(value ?? "");
    return text ? [{ label: field.label, text }] : [];
  });

  return (
    <article className="flex flex-col gap-3 rounded-2xl border border-line bg-canvas p-5" aria-labelledby={`proposal-${proposal.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 id={`proposal-${proposal.id}`} className="text-h4 wrap-anywhere text-ink">{proposal.title}</h3>
          <p className="text-caption text-ink-muted">
            {[proposal.formatName, proposal.level ? PROPOSAL_LEVEL_LABELS[proposal.level] : null, proposal.submittedLabel ? `Sent ${proposal.submittedLabel}` : null].filter(Boolean).join(" · ")}
          </p>
        </div>
        <Chip size="sm" tone={proposal.status === "WITHDRAWN" ? "outline" : "neutral"}>{PROPOSAL_STATUS_LABELS[proposal.status]}</Chip>
      </div>
      {SPEAKER_STATUS_NOTES[proposal.status] && !editing ? (
        <Callout tone={proposal.status === "ACCEPTED" || proposal.status === "CONFIRMED" ? "success" : "info"}>
          {proposal.status === "ACCEPTED" && !canRespond ? "The organisers accepted this proposal." : SPEAKER_STATUS_NOTES[proposal.status]}
        </Callout>
      ) : null}
      {canRespond && !editing ? (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Your answer">
          <Button size="sm" startIcon={<Check />} loading={pending} onClick={() => respond("CONFIRM")}>Confirm I&apos;ll speak</Button>
          <Button size="sm" variant="dangerQuiet" startIcon={<X />} disabled={pending} onClick={() => setConfirmDecline(true)}>I can&apos;t speak</Button>
        </div>
      ) : null}
      {editing ? (
        <ProposalForm
          mode={handle.kind === "token" ? { kind: "token", token: handle.token } : { kind: "own", proposalId: proposal.id }}
          formats={formats}
          fields={fields}
          initial={proposal}
          onSaved={() => setEditing(false)}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          <p className="whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{proposal.abstract}</p>
          {proposal.details ? (
            <div>
              <p className="text-label text-ink">Notes for the reviewers</p>
              <p className="whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{proposal.details}</p>
            </div>
          ) : null}
          {proposal.coSpeakers.length > 0 ? <p className="text-body-ui text-ink-secondary"><span className="text-label text-ink">Co-speakers:</span> {proposal.coSpeakers.map((speaker) => speaker.name).join(", ")}</p> : null}
          {answerLines.length > 0 ? (
            <dl className="flex flex-col gap-1.5">
              {answerLines.map((line) => (
                <div key={line.label}>
                  <dt className="text-label text-ink">{line.label}</dt>
                  <dd className="whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{line.text}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {canEdit || canWithdraw ? (
            <div className="flex flex-wrap gap-2">
              {canEdit ? <Button size="sm" variant="secondary" startIcon={<Pencil />} onClick={() => setEditing(true)}>Edit</Button> : null}
              {canWithdraw ? <Button size="sm" variant="dangerQuiet" startIcon={<Undo2 />} loading={pending} onClick={() => setConfirm(true)}>Withdraw</Button> : null}
            </div>
          ) : null}
        </>
      )}
      <ConfirmationDialog
        open={confirmDecline}
        title="Decline this invitation to speak?"
        message="The organisers will know you can't speak. You can't undo this from here."
        confirmLabel="I can't speak"
        loading={pending}
        onCancel={() => setConfirmDecline(false)}
        onConfirm={() => respond("DECLINE")}
      />
      <ConfirmationDialog
        open={confirm}
        title="Withdraw this proposal?"
        message="The organisers won't consider it any more. You can't undo this, but you can send a new proposal while the call is open."
        confirmLabel="Withdraw"
        loading={pending}
        onCancel={() => setConfirm(false)}
        onConfirm={withdraw}
      />
    </article>
  );
}
