import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { DecisionForm } from "@/components/proposal-review/DecisionForm";
import { ReviewForm } from "@/components/proposal-review/ReviewForm";
import { Button } from "@/components/ui/button";
import { Callout, Card, Chip } from "@/components/ui/display";
import { loadProposalForReview, resolveProposalReviewer } from "@/lib/core/proposalReviews";
import { guardEventDashboard } from "@/lib/dashboardGuards";
import { formatDayTime } from "@/lib/format/datetime";
import { PENDING_DECISION_LABELS } from "@/lib/proposalDecisions";
import { RECOMMENDATION_LABELS, formatAverage } from "@/lib/proposalReview";
import { PROPOSAL_LEVEL_LABELS, PROPOSAL_STATUS_LABELS } from "@/lib/speakerCall";

export const metadata: Metadata = { title: "Review proposal", robots: { index: false, follow: false } };

type Props = { params: Promise<{ orgSlug: string; eventId: string; proposalId: string }> };

/**
 * `/dashboard/:orgSlug/event/:eventId/proposals/:proposalId`: one proposal
 * and the viewer's review (docs/SPEAKER_CALL.md, "Reviewing proposals").
 * A proposal the viewer may not see (another call's, withdrawn for a
 * reviewer, one they are a speaker on) is a 404, like a missing one.
 */
export default async function ProposalReviewPage({ params }: Props) {
  const { orgSlug, eventId, proposalId } = await params;
  const access = await guardEventDashboard(orgSlug, eventId);
  const ctx = await resolveProposalReviewer(access.userId, { organisationSlug: access.organisation.slug, eventId });
  if (!ctx) notFound();
  const proposal = await loadProposalForReview(ctx, proposalId);
  if (!proposal) notFound();
  const basePath = `/dashboard/${ctx.organisationSlug}/event/${ctx.event.id}/proposals`;
  const nextHref = proposal.nextToReviewId ? `${basePath}/${encodeURIComponent(proposal.nextToReviewId)}` : null;
  const meta = [
    proposal.formatName ? `${proposal.formatName}${proposal.durationMinutes ? ` (${proposal.durationMinutes} min)` : ""}` : null,
    proposal.level ? PROPOSAL_LEVEL_LABELS[proposal.level] : null,
    proposal.submittedAt ? `Sent ${formatDayTime(proposal.submittedAt, ctx.event.timezone)}` : null,
  ].filter(Boolean);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button asChild variant="quiet" size="sm">
          <Link href={basePath}>
            <ArrowLeft aria-hidden className="size-4" />
            All proposals
          </Link>
        </Button>
        {nextHref ? (
          <Button asChild variant="secondary" size="sm">
            <Link href={nextHref}>
              Next to review
              <ArrowRight aria-hidden className="size-4" />
            </Link>
          </Button>
        ) : null}
      </div>

      <header className="flex flex-col gap-2">
        <p className="text-caption text-ink-muted">{ctx.event.title}</p>
        <h1 className="text-h1 wrap-anywhere text-ink">{proposal.title}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Chip size="sm">{PROPOSAL_STATUS_LABELS[proposal.status]}</Chip>
          {proposal.decision?.pending ? <Chip size="sm" tone="warning">{`${PENDING_DECISION_LABELS[proposal.decision.pending]}, not sent yet`}</Chip> : null}
          {meta.length > 0 ? <span className="text-caption text-ink-muted">{meta.join(" · ")}</span> : null}
        </div>
      </header>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)]">
        <div className="flex flex-col gap-5">
          <Card as="section" aria-labelledby="proposal-speakers">
            <h2 id="proposal-speakers" className="text-h4 text-ink">Speakers</h2>
            {proposal.speakers ? (
              <ul className="mt-2 flex flex-col gap-1">
                {proposal.speakers.map((speaker, index) => (
                  <li key={`${speaker.name}-${index}`} className="text-body-ui text-ink-secondary wrap-anywhere">
                    {speaker.name}
                    {speaker.email ? <span className="text-ink-muted"> · {speaker.email}</span> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-body-ui text-ink-secondary">Hidden: this call uses anonymous review.</p>
            )}
          </Card>

          <Card as="section" aria-labelledby="proposal-abstract">
            <h2 id="proposal-abstract" className="text-h4 text-ink">Abstract</h2>
            <p className="mt-2 whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{proposal.abstract}</p>
            {proposal.details ? (
              <>
                <h3 className="mt-4 text-label text-ink">Notes for the reviewers</h3>
                <p className="mt-1 whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{proposal.details}</p>
              </>
            ) : null}
          </Card>

          {proposal.answers.length > 0 ? (
            <Card as="section" aria-labelledby="proposal-answers">
              <h2 id="proposal-answers" className="text-h4 text-ink">Answers</h2>
              <dl className="mt-2 flex flex-col gap-2">
                {proposal.answers.map((answer, index) => (
                  <div key={`${answer.label}-${index}`}>
                    <dt className="text-label text-ink">{answer.label}</dt>
                    <dd className="whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{answer.text}</dd>
                  </div>
                ))}
              </dl>
            </Card>
          ) : null}

          {proposal.reviews ? (
            <Card as="section" aria-labelledby="proposal-reviews">
              <h2 id="proposal-reviews" className="text-h4 text-ink">Reviews</h2>
              <p className="mt-1 text-caption text-ink-muted">
                {proposal.summary && proposal.summary.count > 0
                  ? `Average ${formatAverage(proposal.summary.average)} from ${proposal.summary.count === 1 ? "1 review" : `${proposal.summary.count} reviews`} · ${proposal.summary.recommendations.ACCEPT} accept · ${proposal.summary.recommendations.MAYBE} maybe · ${proposal.summary.recommendations.REJECT} reject`
                  : proposal.reviews.length > 0
                    ? "No counted reviews yet."
                    : "No reviews yet."}
                {proposal.summary && proposal.summary.notCounted > 0 ? ` ${proposal.summary.notCounted === 1 ? "1 review isn't" : `${proposal.summary.notCounted} reviews aren't`} counted.` : ""}
              </p>
              {proposal.reviews.length > 0 ? (
                <ul className="mt-3 flex flex-col gap-3">
                  {proposal.reviews.map((review) => (
                    <li key={review.id} className="rounded-lg border border-line p-3">
                      <p className="text-label text-ink wrap-anywhere">
                        {review.mine ? "You" : review.reviewerName} · {review.score}/5
                        {review.recommendation ? ` · ${RECOMMENDATION_LABELS[review.recommendation]}` : ""}
                      </p>
                      {review.notCounted ? (
                        <p className="mt-1 text-caption text-ink-muted">Not counted: this reviewer is now a speaker on this proposal, so their review is left out of the average.</p>
                      ) : null}
                      {review.comment ? <p className="mt-1 whitespace-pre-line wrap-anywhere text-body-ui text-ink-secondary">{review.comment}</p> : null}
                      <p className="mt-1 text-caption text-ink-muted">Updated {formatDayTime(review.updatedAt, ctx.event.timezone)}</p>
                    </li>
                  ))}
                </ul>
              ) : null}
            </Card>
          ) : null}
        </div>

        <aside aria-labelledby="your-review" className="flex flex-col gap-3 lg:sticky lg:top-6 lg:self-start">
          {proposal.decision ? (
            <Card as="section" aria-labelledby="proposal-decision">
              <h2 id="proposal-decision" className="text-h4 text-ink">Decision</h2>
              <div className="mt-3">
                {proposal.decision.canDecide ? (
                  <DecisionForm organisationSlug={ctx.organisationSlug} eventId={ctx.event.id} proposalId={proposal.id} status={proposal.status} pending={proposal.decision.pending} />
                ) : proposal.isOwn ? (
                  <Callout tone="info">You&apos;re a speaker on this proposal, so another organiser decides on it.</Callout>
                ) : (
                  <p className="text-body-ui text-ink-secondary">
                    {proposal.status === "WITHDRAWN"
                      ? "The speaker withdrew this proposal."
                      : `${PROPOSAL_STATUS_LABELS[proposal.status]}${proposal.decision.sentAt ? `: decision sent ${formatDayTime(proposal.decision.sentAt, ctx.event.timezone)}` : ""}.`}
                    {proposal.decision.respondedAt ? ` The speaker answered ${formatDayTime(proposal.decision.respondedAt, ctx.event.timezone)}.` : ""}
                    {proposal.status === "ACCEPTED" || proposal.status === "CONFIRMED" ? (proposal.decision.scheduled ? " It is in the schedule." : " It waits in the schedule's Unscheduled tray.") : ""}
                  </p>
                )}
              </div>
            </Card>
          ) : null}
          <Card>
            <h2 id="your-review" className="text-h4 text-ink">Your review</h2>
            <div className="mt-3">
              {proposal.canReview ? (
                <ReviewForm organisationSlug={ctx.organisationSlug} eventId={ctx.event.id} proposalId={proposal.id} initial={proposal.myReview} nextHref={nextHref} />
              ) : proposal.isOwn ? (
                <Callout tone="info">You&apos;re a speaker on this proposal, so you can&apos;t review it.</Callout>
              ) : (
                <Callout tone="info">
                  Reviews are closed for this proposal.
                  {proposal.myReview ? ` You gave it ${proposal.myReview.score}/5.` : ""}
                </Callout>
              )}
            </div>
          </Card>
        </aside>
      </div>
    </div>
  );
}
