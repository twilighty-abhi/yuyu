"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ProposalDecision, SpeakerProposalStatus } from "@prisma/client";
import { setProposalDecisionAction } from "@/app/actions/proposal-decisions";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { RadioCard, RadioGroup } from "@/components/ui/choice";
import { DECISION_LABELS, PENDING_DECISION_LABELS, PROPOSAL_DECISIONS, canSetDecision } from "@/lib/proposalDecisions";

type Props = {
  organisationSlug: string;
  eventId: string;
  proposalId: string;
  /** What the speaker has been told. */
  status: SpeakerProposalStatus;
  pending: ProposalDecision | null;
};

const NONE = "NONE";

/**
 * The organisers' private decision on one proposal (docs/SPEAKER_CALL.md,
 * "Decisions"). Saving changes nothing for the speaker: the decision is
 * emailed, and becomes the status, only with **Send decisions**. The server
 * re-checks `events.manage`, the speaker-on rule and the status.
 */
export function DecisionForm({ organisationSlug, eventId, proposalId, status, pending: initial }: Props) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const [choice, setChoice] = useState<string>(initial ?? NONE);
  const options = PROPOSAL_DECISIONS.filter((decision) => canSetDecision(status, decision));

  const save = () =>
    startTransition(async () => {
      const decision = choice === NONE ? null : (choice as ProposalDecision);
      const result = await setProposalDecisionAction({ organisationSlug, eventId, proposalId, decision });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(decision ? `Marked ${PENDING_DECISION_LABELS[decision].toLowerCase()}. Not sent yet.` : "Decision cleared", "success");
      router.refresh();
    });

  return (
    <form
      className="flex flex-col gap-3"
      aria-label="Decision"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <RadioGroup value={choice} onValueChange={setChoice} aria-label="Decision" className="grid grid-cols-2 gap-2">
        {options.map((decision) => (
          <RadioCard key={decision} value={decision} label={DECISION_LABELS[decision]} disabled={busy} />
        ))}
        <RadioCard value={NONE} label={status === "WAITLISTED" ? "Keep waitlisted" : "No decision"} disabled={busy} />
      </RadioGroup>
      <p className="text-caption text-ink-muted">
        The speaker isn&apos;t told until you press <strong>Send decisions</strong> on the proposal list.
      </p>
      <div>
        <Button type="submit" loading={busy} disabled={(initial ?? NONE) === choice}>
          Save decision
        </Button>
      </div>
    </form>
  );
}
