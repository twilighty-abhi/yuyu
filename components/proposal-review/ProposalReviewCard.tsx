import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { proposalReviewCounts, resolveProposalReviewer } from "@/lib/core/proposalReviews";

/**
 * "Proposals to review" on the event dashboard (docs/SPEAKER_CALL.md,
 * "Reviewing proposals") for people who review without running the call:
 * the `REVIEW_PROPOSALS` grant. Renders nothing when the viewer has no
 * review access or the event has no call.
 */
export async function ProposalReviewCard({ userId, organisationSlug, eventId }: { userId: string; organisationSlug: string; eventId: string }) {
  const ctx = await resolveProposalReviewer(userId, { organisationSlug, eventId });
  if (!ctx?.call) return null;
  const counts = await proposalReviewCounts(ctx);
  return (
    <section aria-labelledby="proposal-review-card-title" className="flex flex-wrap items-center gap-4 rounded-2xl border border-line bg-subtle p-5">
      <div className="min-w-0 flex-[1_1_240px]">
        <h2 id="proposal-review-card-title" className="text-h4 text-ink">Proposals to review</h2>
        <p className="mt-0.5 text-body-ui text-ink-secondary">
          {counts.visible === 0
            ? "No proposals to review yet."
            : counts.toReview === 0
              ? "You've reviewed every proposal you can."
              : `${counts.toReview === 1 ? "1 proposal" : `${counts.toReview} proposals`} waiting for your review.`}
        </p>
      </div>
      <Button asChild variant="secondary" className="shrink-0">
        <Link href={`/dashboard/${organisationSlug}/event/${eventId}/proposals`}>
          Review proposals
          <ArrowRight aria-hidden className="size-4" />
        </Link>
      </Button>
    </section>
  );
}
