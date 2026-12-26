import { auth } from "@/lib/auth";
import { recordAuditEvent } from "@/lib/audit";
import { csvStreamResponse, EXPORT_NO_STORE_HEADERS, exportNotFound } from "@/lib/csvExport";
import { prisma } from "@/lib/db";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { checkRateLimitById } from "@/lib/rateLimit";
import { databaseKnowsTimeZone, loadOrgAnalyticsRows, loadOrgDefaultTimeZone, OrgAnalyticsTimeoutError, resolveGroupFilter, withAnalyticsSnapshot } from "@/lib/orgAnalytics";
import { activeFilterNames, parseOrgAnalyticsFiltersStrict, resolveWindow } from "@/lib/orgAnalytics/filters";
import { ORG_ANALYTICS_CSV_HEADER, orgAnalyticsCsvRow } from "@/lib/orgAnalytics/csv";
import { sortOrgRows } from "@/lib/orgAnalyticsMetrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ orgSlug: string }> };

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const BATCH = 500;
/** Longest query string accepted; the page never builds one near this. */
const MAX_QUERY = 2048;

function filename(orgName: string, fromDay: string | null, toDay: string) {
  const safe = orgName.replace(/[^a-zA-Z0-9 _-]/g, "").replace(/\s+/g, "_").slice(0, 50) || "organisation";
  return `analytics_${safe}_${fromDay ?? "start"}_${toDay}.csv`;
}

/**
 * Organisation analytics → "Download CSV": one row per event and series date
 * the page's filters count, newest first. Takes the same parameters as the
 * page (period, zone, basis, event and people filters), parsed strictly.
 * Owners and admins of the organisation only; a missing session, another
 * organisation, a plain member and any malformed parameter all get the same
 * empty 404. Counts and titles only: never names, emails, tickets or
 * answers. Audited with the period and the names (never the values) of the
 * filters, and rate limited per user.
 */
export async function GET(request: Request, context: RouteContext) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return exportNotFound();

  const { orgSlug } = await context.params;
  const url = new URL(request.url);
  if (!SLUG.test(orgSlug) || url.search.length > MAX_QUERY) return exportNotFound();

  const organisation = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true, name: true } });
  if (!organisation) return exportNotFound();
  const membership = await getMembership(userId, organisation.id);
  if (!hasOrgPermission(membership, "analytics.view")) return exportNotFound();

  const now = new Date();
  const orgTimeZone = await loadOrgDefaultTimeZone(organisation.id);
  const parsed = parseOrgAnalyticsFiltersStrict(url.searchParams, { orgTimeZone, now });
  if (!parsed || !(await databaseKnowsTimeZone(parsed.tz))) return exportNotFound();

  if (!(await checkRateLimitById("orgAnalyticsExport", `user:${userId}`))) {
    return new Response(null, { status: 429, headers: { ...EXPORT_NO_STORE_HEADERS, "Retry-After": "3600" } });
  }

  const filters = await resolveGroupFilter(organisation.id, parsed);
  const window = resolveWindow(filters, now);
  let rows;
  try {
    ({ rows } = await withAnalyticsSnapshot((db) => loadOrgAnalyticsRows(db, organisation.id, filters, { from: window.from, toExclusive: window.toExclusive })));
  } catch (error) {
    if (error instanceof OrgAnalyticsTimeoutError) return new Response(null, { status: 503, headers: { ...EXPORT_NO_STORE_HEADERS, "Retry-After": "60" } });
    throw error;
  }
  await recordAuditEvent({
    action: "ORG_ANALYTICS_EXPORTED",
    actorUserId: userId,
    organisationId: organisation.id,
    targetType: "Organisation",
    targetId: organisation.id,
    // Filter names only: tag text is organiser content and stays out of the audit.
    metadata: { range: filters.range, from: filters.from, to: filters.to, basis: filters.basis, tz: filters.tz, filters: activeFilterNames(filters).join(",") || "none", rows: rows.length },
  });

  const sorted = sortOrgRows(rows, "date", now);
  return csvStreamResponse({
    header: [...ORG_ANALYTICS_CSV_HEADER],
    filename: filename(organisation.name, window.fromDay, window.toDay),
    errorMessage: "Unable to export analytics.",
    batches: async function* () {
      for (let index = 0; index < sorted.length; index += BATCH) yield sorted.slice(index, index + BATCH).map((row) => orgAnalyticsCsvRow(row, now, filters.basis));
    },
  });
}
