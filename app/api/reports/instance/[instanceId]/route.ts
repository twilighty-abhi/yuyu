import { auth } from "@/lib/auth";
import { recordAuditEvent } from "@/lib/audit";
import { createEventReportPdf, getOccurrenceReportMetrics, isReportAvailable, reportFilename } from "@/lib/eventReport";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { isUserRateLimited } from "@/lib/actionRateLimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };

function tooMany() {
  return new Response(null, { status: 429, headers: { ...NO_STORE, "Retry-After": "3600" } });
}

function missing() {
  return new Response(null, { status: 404, headers: NO_STORE });
}

type ReportRouteContext = { params: Promise<{ instanceId: string }> };

export async function GET(_request: Request, context: ReportRouteContext) {
  const session = await auth();
  if (!session?.user?.id) return missing();

  const { instanceId } = await context.params;
  // Authorise on one row before loading the report, which reads every registration of the date.
  const instance = await prisma.eventInstance.findUnique({ where: { id: instanceId }, select: { endDateTime: true, series: { select: { organisationId: true } } } });
  if (!instance || !isReportAvailable(instance.endDateTime)) return missing();
  const membership = await getMembership(session.user.id, instance.series.organisationId);
  if (!hasOrgPermission(membership, "analytics.view")) return missing();
  if (await isUserRateLimited("report", session.user.id)) return tooMany();

  const metrics = await getOccurrenceReportMetrics(instanceId);
  if (!metrics || metrics.organisationId !== instance.series.organisationId) return missing();

  const pdf = await createEventReportPdf(metrics);
  await recordAuditEvent({ action: "EVENT_OCCURRENCE_REPORT_DOWNLOADED", actorUserId: session.user.id, organisationId: metrics.organisationId, targetType: "EventInstance", targetId: metrics.targetId });
  return new Response(pdf as unknown as BodyInit, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${reportFilename(metrics)}"`,
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
