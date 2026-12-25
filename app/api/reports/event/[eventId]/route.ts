import { auth } from "@/lib/auth";
import { recordAuditEvent } from "@/lib/audit";
import { createEventReportPdf, getEventReportMetrics, isReportAvailable, reportFilename } from "@/lib/eventReport";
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

type ReportRouteContext = { params: Promise<{ eventId: string }> };

export async function GET(_request: Request, context: ReportRouteContext) {
  const session = await auth();
  if (!session?.user?.id) return missing();

  const { eventId } = await context.params;
  // Authorise on one row before loading the report, which reads every registration and answer.
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { organisationId: true, endDateTime: true } });
  if (!event || !isReportAvailable(event.endDateTime)) return missing();
  const membership = await getMembership(session.user.id, event.organisationId);
  if (!hasOrgPermission(membership, "analytics.view")) return missing();
  if (await isUserRateLimited("report", session.user.id)) return tooMany();

  const metrics = await getEventReportMetrics(eventId);
  if (!metrics || metrics.organisationId !== event.organisationId) return missing();

  const pdf = await createEventReportPdf(metrics);
  await recordAuditEvent({ action: "EVENT_REPORT_DOWNLOADED", actorUserId: session.user.id, organisationId: metrics.organisationId, targetType: "Event", targetId: metrics.targetId });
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
