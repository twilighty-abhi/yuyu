"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Send } from "lucide-react";
import { sendProposalDecisionsAction } from "@/app/actions/proposal-decisions";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/display";
import { pendingDecisionLine, type DecisionSummary } from "@/lib/proposalDecisions";

type Props = {
  organisationSlug: string;
  eventId: string;
  summary: DecisionSummary;
  /** The organisation's email template settings (owners and admins design the three emails there). */
  templatesHref: string | null;
};

/**
 * Decisions at a glance and the **Send decisions** button
 * (docs/SPEAKER_CALL.md, "Decisions"). Nothing is emailed until it is
 * pressed and confirmed; the server refuses when any pending decision
 * changed since this page loaded (it compares `pendingDigest`).
 */
export function SendDecisionsPanel({ organisationSlug, eventId, summary, templatesHref }: Props) {
  const router = useRouter();
  const { showToast } = useToast();
  const [busy, startTransition] = useTransition();
  const [confirm, setConfirm] = useState(false);
  const { pending, pendingTotal, sent } = summary;

  const send = () => {
    setConfirm(false);
    startTransition(async () => {
      const result = await sendProposalDecisionsAction({ organisationSlug, eventId, expected: summary.pendingDigest });
      if (!result.ok) {
        showToast(result.error, "error");
        router.refresh();
        return;
      }
      const count = result.data?.sent ?? 0;
      showToast(count === 1 ? "1 decision sent" : `${count} decisions sent`, "success");
      router.refresh();
    });
  };

  const sentLine = [
    sent.accepted ? `${sent.accepted} accepted, waiting for the speaker` : null,
    sent.confirmed ? `${sent.confirmed} confirmed` : null,
    sent.declined ? `${sent.declined} declined by the speaker` : null,
    sent.waitlisted ? `${sent.waitlisted} waitlisted` : null,
    sent.rejected ? `${sent.rejected} not selected` : null,
  ].filter(Boolean);

  return (
    <Card as="section" aria-labelledby="send-decisions">
      <CardHeader
        title={<span id="send-decisions">Decisions</span>}
        description={pendingTotal > 0 ? `Ready to send: ${pendingDecisionLine(pending)}.` : "Choose a decision on each proposal, then send them all at once."}
        action={
          <Button startIcon={<Send />} disabled={pendingTotal === 0} loading={busy} onClick={() => setConfirm(true)}>
            {pendingTotal > 0 ? `Send ${pendingTotal === 1 ? "1 decision" : `${pendingTotal} decisions`}` : "Send decisions"}
          </Button>
        }
      />
      <div className="mt-3 flex flex-col gap-1 text-body-ui text-ink-secondary">
        <p>{summary.undecided === 1 ? "1 submitted proposal has no decision yet." : `${summary.undecided} submitted proposals have no decision yet.`}</p>
        {sentLine.length > 0 ? <p>Sent so far: {sentLine.join(" · ")}.</p> : null}
        {templatesHref ? (
          <p className="text-caption text-ink-muted">
            Change the wording of the accepted, waitlisted and not selected emails in{" "}
            <Link href={templatesHref} className="font-semibold text-ink underline underline-offset-4">Email templates</Link>.
          </p>
        ) : null}
      </div>
      <ConfirmationDialog
        open={confirm}
        title={pendingTotal === 1 ? "Send 1 decision?" : `Send ${pendingTotal} decisions?`}
        message={`Each speaker gets an email now: ${pendingDecisionLine(pending)}. Accepted speakers are asked to confirm. You can't take a sent acceptance or rejection back; a waitlisted proposal can still be accepted later.`}
        confirmLabel="Send decisions"
        loading={busy}
        onCancel={() => setConfirm(false)}
        onConfirm={send}
      />
    </Card>
  );
}
