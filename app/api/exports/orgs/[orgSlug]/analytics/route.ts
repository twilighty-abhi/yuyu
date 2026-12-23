import { auth } from "@/lib/auth";
import { recordAuditEvent } from "@/lib/audit";
import { csvStreamResponse, EXPORT_NO_STORE_HEADERS, exportFilename, exportNotFound } from "@/lib/csvExport";
import { prisma } from "@/lib/db";
import { getMembership, isOrgAdmin } from "@/lib/permissions";
import { checkRateLimitById } from "@/lib/rateLimit";
import { loadOrgAnalyticsRows } from "@/lib/orgAnalytics";
import { ORG_ANALYTICS_CSV_HEADER, ORG_ANALYTICS_RANGES, orgAnalyticsCsvRow, orgAnalyticsWindow, sortOrgRows } from "@/lib/orgAnalyticsMetrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ orgSlug: string }> };

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const BATCH = 500;

/**
 * Organisation analytics → "Download CSV": one row per event and series date
 * that started in the chosen window, newest first. Owners and admins of the
 * organisation only; a missing session, another organisation, a plain
 * member and a malformed parameter all get the same empty 404. Counts and
 * titles only: never names, emails, tickets or answers. Audited with the
 * range name, and rate limited per user.
 */
export async function GET(request: Request, context: RouteContext) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return exportNotFound();

  const { orgSlug } = await context.params;
  const range = new URL(request.url).searchParams.get("range") ?? "12m";
  if (!SLUG.test(orgSlug) || !(ORG_ANALYTICS_RANGES as readonly string[]).includes(range)) return exportNotFound();

  const organisation = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true, name: true } });
  if (!organisation) return exportNotFound();
  const membership = await getMembership(userId, organisation.id);
  if (!membership || !isOrgAdmin(membership.role)) return exportNotFound();

  if (!(await checkRateLimitById("orgAnalyticsExport", `user:${userId}`))) {
    return new Response(null, { status: 429, headers: { ...EXPORT_NO_STORE_HEADERS, "Retry-After": "3600" } });
  }

  const now = new Date();
  const { rows } = await loadOrgAnalyticsRows(organisation.id, orgAnalyticsWindow(range as (typeof ORG_ANALYTICS_RANGES)[number], now));
  await recordAuditEvent({
    action: "ORG_ANALYTICS_EXPORTED",
    actorUserId: userId,
    organisationId: organisation.id,
    targetType: "Organisation",
    targetId: organisation.id,
    metadata: { range, rows: rows.length },
  });

  const sorted = sortOrgRows(rows, "date", now);
  return csvStreamResponse({
    header: [...ORG_ANALYTICS_CSV_HEADER],
    filename: exportFilename("analytics", organisation.name),
    errorMessage: "Unable to export analytics.",
    batches: async function* () {
      for (let index = 0; index < sorted.length; index += BATCH) yield sorted.slice(index, index + BATCH).map((row) => orgAnalyticsCsvRow(row, now));
    },
  });
}
