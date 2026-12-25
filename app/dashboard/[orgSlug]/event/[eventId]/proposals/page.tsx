import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Download } from "lucide-react";
import { EventManageHeader } from "@/components/dashboard/EventManageHeader";
import { GalleryPagination } from "@/components/event/GalleryPagination";
import { HelpLink } from "@/components/help/HelpLink";
import { ReviewFilters } from "@/components/proposal-review/ReviewFilters";
import { ReviewListTable } from "@/components/proposal-review/ReviewListTable";
import { SendDecisionsPanel } from "@/components/proposal-review/SendDecisionsPanel";
import { Button } from "@/components/ui/button";
import { Callout, EmptyState, SectionHeading } from "@/components/ui/display";
import { loadDecisionSummary } from "@/lib/core/proposalDecisions";
import { listProposalsForReview, resolveProposalReviewer } from "@/lib/core/proposalReviews";
import { guardEventDashboard } from "@/lib/dashboardGuards";
import { prisma } from "@/lib/db";
import { formatDayTime } from "@/lib/format/datetime";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { REVIEW_LIST_CAP, parseReviewListFilters, reviewListQuery } from "@/lib/proposalReview";

export const metadata: Metadata = { title: "Proposals", robots: { index: false, follow: false } };

type Props = {
  params: Promise<{ orgSlug: string; eventId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * `/dashboard/:orgSlug/event/:eventId/proposals`: the call-for-speakers
 * review list (docs/SPEAKER_CALL.md, "Reviewing proposals"). Call organisers
 * see every proposal with averages, review counts and the CSV; reviewers
 * (`REVIEW_PROPOSALS`) see the proposals they may review and their own
 * scores only. The layout runs the same access check first.
 */
export default async function ProposalReviewListPage({ params, searchParams }: Props) {
  const [{ orgSlug, eventId }, query] = await Promise.all([params, searchParams]);
  const access = await guardEventDashboard(orgSlug, eventId);
  const ctx = await resolveProposalReviewer(access.userId, { organisationSlug: access.organisation.slug, eventId });
  if (!ctx) notFound();
  const event = await prisma.event.findUniqueOrThrow({
    where: { id: ctx.event.id },
    select: { title: true, status: true, privacyType: true, startDateTime: true, endDateTime: true, timezone: true, checkInDayStartMinute: true, page: { select: { accentColor: true } } },
  });
  const filters = parseReviewListFilters(query);
  const list = await listProposalsForReview(ctx, filters);
  const membership = ctx.organiser ? await getMembership(ctx.userId, ctx.organisationId) : null;
  const canDownload = ctx.organiser && hasOrgPermission(membership, "exports.attendees");
  // Decisions (part 3) are the call organisers' alone; reviewers never see them before the speaker does.
  const decisions = ctx.organiser ? await loadDecisionSummary(ctx.event.id) : null;
  const templatesHref = hasOrgPermission(membership, "emailTemplates.manage") ? `/dashboard/${ctx.organisationSlug}/settings/email-templates` : null;
  const basePath = `/dashboard/${ctx.organisationSlug}/event/${ctx.event.id}/proposals`;
  const back = ctx.organiser
    ? { href: `/dashboard/${ctx.organisationSlug}/event/${ctx.event.id}/speaker-call`, label: "Call for speakers" }
    : { href: `/dashboard/${ctx.organisationSlug}/event/${ctx.event.id}`, label: "Back to event" };
  const filtered = Boolean(filters.status || filters.formatId || filters.level || filters.q || filters.review !== "all");

  return (
    <div className="flex flex-col gap-6">
      <EventManageHeader
        back={back}
        event={{ title: event.title, status: event.status, privacyType: event.privacyType, startDateTime: event.startDateTime, endDateTime: event.endDateTime, timezone: event.timezone, checkInDayStartMinute: event.checkInDayStartMinute, accentColor: event.page?.accentColor }}
      />
      <SectionHeading
        as="h2"
        title="Proposals"
        description={
          ctx.organiser
            ? "Every proposal with its reviews. Reviewers see only their own scores, and never a proposal they are a speaker on."
            : "Score each proposal from 1 to 5. Only the organisers see your scores and comments."
        }
        action={
          <div className="flex flex-wrap items-center gap-2">
            {canDownload && list.total > 0 ? (
              <Button asChild variant="secondary" size="sm">
                <a href={`/api/exports/events/${encodeURIComponent(ctx.event.id)}/proposals${reviewListQuery({ ...filters, page: 1 })}`} download>
                  <Download aria-hidden className="size-4" />
                  Download CSV
                </a>
              </Button>
            ) : null}
            <HelpLink article="event-page/reviewing-proposals" />
          </div>
        }
      />

      {!ctx.call ? (
        <EmptyState title="No call for speakers yet">This event isn&apos;t collecting proposals.</EmptyState>
      ) : (
        <>
          {ctx.namesHidden ? (
            <Callout tone="info" title="Anonymous review">
              The organisers have hidden speaker names, so you can judge each proposal on what it says.
            </Callout>
          ) : null}
          {decisions ? (
            <SendDecisionsPanel organisationSlug={ctx.organisationSlug} eventId={ctx.event.id} summary={decisions} templatesHref={templatesHref} />
          ) : null}
          <p role="status" aria-live="polite" className="text-body-ui text-ink-secondary">
            {list.toReview === 0 ? "Nothing left for you to review." : list.toReview === 1 ? "1 proposal left for you to review." : `${list.toReview} proposals left for you to review.`}
          </p>
          <ReviewFilters action={basePath} filters={filters} formats={list.formats} organiser={ctx.organiser} />
          {list.capped ? (
            <Callout tone="warning">This list shows the first {REVIEW_LIST_CAP.toLocaleString("en-GB")} matching proposals. Narrow it with the filters, or download the CSV for all of them.</Callout>
          ) : null}
          {list.total === 0 ? (
            <EmptyState title={filtered ? "No matching proposals" : "No proposals yet"}>
              {filtered ? (
                <Link href={basePath} className="font-semibold text-ink underline underline-offset-4">Show all proposals</Link>
              ) : (
                "Proposals appear here once speakers send them."
              )}
            </EmptyState>
          ) : (
            <>
              <p className="text-caption text-ink-muted">{list.total === 1 ? "1 proposal" : `${list.total} proposals`}</p>
              <ReviewListTable
                organiser={ctx.organiser}
                rows={list.rows.map((row) => ({
                  ...row,
                  href: `${basePath}/${encodeURIComponent(row.id)}`,
                  submittedLabel: row.submittedAt ? formatDayTime(row.submittedAt, ctx.event.timezone) : null,
                }))}
              />
              <GalleryPagination page={list.page} totalPages={list.totalPages} hrefFor={(page) => `${basePath}${reviewListQuery({ ...filters, page })}`} label="Proposal pages" />
            </>
          )}
        </>
      )}
    </div>
  );
}
