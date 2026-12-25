"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ProposalRecommendation } from "@prisma/client";
import { deleteProposalReviewAction, saveProposalReviewAction } from "@/app/actions/proposal-reviews";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { RadioCard, RadioGroup } from "@/components/ui/choice";
import { Dropdown, Field, Textarea } from "@/components/ui/field";
import { PROPOSAL_RECOMMENDATIONS, RECOMMENDATION_LABELS, REVIEW_COMMENT_MAX, REVIEW_SCORE_MAX, REVIEW_SCORE_MIN, SCORE_LABELS } from "@/lib/proposalReview";

type Props = {
  organisationSlug: string;
  eventId: string;
  proposalId: string;
  initial: { score: number; recommendation: ProposalRecommendation | null; comment: string } | null;
  /** Where "Save and go to the next" goes; null when nothing else is left to review. */
  nextHref: string | null;
};

const SCORES = Array.from({ length: REVIEW_SCORE_MAX - REVIEW_SCORE_MIN + 1 }, (_, index) => REVIEW_SCORE_MIN + index);

/**
 * The reviewer's own score (1 to 5), recommendation and private comment on
 * one proposal (docs/SPEAKER_CALL.md, "Reviewing proposals"). The server
 * re-checks access, the speaker-on rule and the proposal's status on save.
 */
export function ReviewForm({ organisationSlug, eventId, proposalId, initial, nextHref }: Props) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [score, setScore] = useState(initial ? String(initial.score) : "");
  const [recommendation, setRecommendation] = useState<string>(initial?.recommendation ?? "");
  const [comment, setComment] = useState(initial?.comment ?? "");
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);

  const save = (goNext: boolean) =>
    startTransition(async () => {
      const result = await saveProposalReviewAction({ organisationSlug, eventId, proposalId, review: { score, recommendation, comment } });
      if (!result.ok) {
        setErrors(result.fieldErrors ?? {});
        showToast(result.error, "error");
        return;
      }
      setErrors({});
      showToast(result.data?.created ? "Review saved" : "Review updated", "success");
      if (goNext && nextHref) router.push(nextHref);
      else router.refresh();
    });

  const remove = () => {
    setConfirmDelete(false);
    startTransition(async () => {
      const result = await deleteProposalReviewAction({ organisationSlug, eventId, proposalId });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      setScore("");
      setRecommendation("");
      setComment("");
      showToast("Review removed", "success");
      router.refresh();
    });
  };

  return (
    <form
      className="flex flex-col gap-4"
      aria-label="Your review"
      onSubmit={(event) => {
        event.preventDefault();
        save(false);
      }}
    >
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-label text-ink">Score</legend>
        <RadioGroup value={score} onValueChange={setScore} required aria-describedby={errors.score ? "review-score-error" : undefined} className="grid grid-cols-[repeat(auto-fit,minmax(72px,1fr))] gap-2">
          {SCORES.map((value) => (
            <RadioCard key={value} value={String(value)} label={value} description={SCORE_LABELS[value]} disabled={pending} />
          ))}
        </RadioGroup>
        {errors.score ? <p id="review-score-error" className="text-caption text-danger-fg">{errors.score[0]}</p> : null}
      </fieldset>
      <Field label="Recommendation" optional error={errors.recommendation?.[0]}>
        <Dropdown value={recommendation} onChange={(event) => setRecommendation(event.target.value)} disabled={pending}>
          <option value="">No recommendation</option>
          {PROPOSAL_RECOMMENDATIONS.map((value) => (
            <option key={value} value={value}>{RECOMMENDATION_LABELS[value]}</option>
          ))}
        </Dropdown>
      </Field>
      <Field label="Comment for the organisers" optional helperText={`Only the organisers see it, never the speaker or other reviewers. Up to ${REVIEW_COMMENT_MAX.toLocaleString("en-GB")} characters.`} error={errors.comment?.[0]}>
        <Textarea value={comment} onChange={(event) => setComment(event.target.value)} maxLength={REVIEW_COMMENT_MAX} rows={5} disabled={pending} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={pending} disabled={!score}>
          {initial ? "Update review" : "Save review"}
        </Button>
        {nextHref ? (
          <Button type="button" variant="secondary" disabled={pending || !score} onClick={() => save(true)}>
            Save and review the next
          </Button>
        ) : null}
        {initial ? (
          <Button type="button" variant="dangerQuiet" disabled={pending} onClick={() => setConfirmDelete(true)}>
            Remove my review
          </Button>
        ) : null}
      </div>
      <ConfirmationDialog
        open={confirmDelete}
        title="Remove your review?"
        message="Your score, recommendation and comment on this proposal will be deleted."
        confirmLabel="Remove"
        loading={pending}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={remove}
      />
    </form>
  );
}
