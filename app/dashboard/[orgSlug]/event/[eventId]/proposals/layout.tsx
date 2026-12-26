import { notFound } from "next/navigation";
import { resolveProposalReviewer } from "@/lib/core/proposalReviews";
import { guardEventDashboard } from "@/lib/dashboardGuards";

// Proposal review (docs/SPEAKER_CALL.md, "Reviewing proposals"): call
// organisers (`events.manage`) and the event's `REVIEW_PROPOSALS` grant.
// Checked here before anything renders, so a refusal is a real 404
// (lib/dashboardGuards.ts); the pages check again.
export default async function ProposalReviewGuardLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ orgSlug: string; eventId: string }>;
}) {
  const { orgSlug, eventId } = await params;
  const access = await guardEventDashboard(orgSlug, eventId);
  if (!(await resolveProposalReviewer(access.userId, { organisationSlug: access.organisation.slug, eventId }))) notFound();
  return children;
}
