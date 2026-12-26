import { auth } from "@/lib/auth";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { PROPOSAL_REVIEW_AUDIT, planProposalCsv, resolveProposalReviewer } from "@/lib/core/proposalReviews";
import { csvStreamResponse, exportFilename, exportFilterNames, exportNotFound } from "@/lib/csvExport";
import { prisma } from "@/lib/db";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { activeReviewFilterNames, parseReviewListFilters } from "@/lib/proposalReview";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ eventId: string }> };

/**
 * Proposals → "Download CSV" (docs/SPEAKER_CALL.md, "Reviewing proposals"):
 * one row per proposal matching the review list's filters, with speaker
 * names and emails, review numbers, review comments and answers. For call
 * organisers (`events.manage`) who may also download guest data
 * (`exports.attendees`); reviewers holding only the `REVIEW_PROPOSALS`
 * grant, everyone else and every malformed request get the same empty 404.
 * The audit records the filter names and row count, never the search text.
 */
export async function GET(request: Request, context: RouteContext) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return exportNotFound();
  const { eventId } = await context.params;
  if (!eventId || eventId.length > 128) return exportNotFound();
  if (await isActionRateLimited("action", userId)) return exportNotFound();

  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, title: true, organisationId: true, organisation: { select: { slug: true } } } });
  if (!event) return exportNotFound();
  const ctx = await resolveProposalReviewer(userId, { organisationSlug: event.organisation.slug, eventId: event.id });
  if (!ctx?.organiser) return exportNotFound();
  if (!hasOrgPermission(await getMembership(userId, event.organisationId), "exports.attendees")) return exportNotFound();

  const filters = parseReviewListFilters(new URL(request.url).searchParams);
  const plan = await planProposalCsv(ctx, filters);
  if (!plan) return exportNotFound();
  await recordAuditEvent({
    action: PROPOSAL_REVIEW_AUDIT.exported,
    actorUserId: userId,
    organisationId: ctx.organisationId,
    targetType: "Event",
    targetId: event.id,
    metadata: { rows: plan.rows, filters: exportFilterNames(activeReviewFilterNames(filters)) },
  });
  return csvStreamResponse({ header: plan.header, batches: plan.batches, filename: exportFilename("proposals", event.title), errorMessage: "Unable to export proposals." });
}
