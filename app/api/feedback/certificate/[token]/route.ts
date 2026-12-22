import { parseCertificateTemplate } from "@/lib/certificateTemplate";
import { certificateMergeValues, renderCustomCertificate, renderDefaultCertificate } from "@/lib/renderCertificate";
import { cachedRender, renderCacheKey } from "@/lib/imageWork";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const filename = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "event";
/** About 1 MB per print-size certificate: a handful of recent ones per process. */
const CERTIFICATE_CACHE = { maxEntries: 24, maxBytes: 32 * 1024 * 1024, ttlMs: 30 * 60_000 };

export async function GET(request: Request, context: RouteContext<"/api/feedback/certificate/[token]">) {
  const { token } = await context.params;
  const safeToken = token.trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(safeToken)) notFound();
  if (!(await checkRateLimitById("certificateDownload", `ip:${getClientIpFromHeaders(request.headers)}`))) {
    return new Response("Too many certificate downloads. Try again shortly.", { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60", "X-Content-Type-Options": "nosniff" } });
  }
  const response = await prisma.eventFeedbackResponse.findUnique({ where: { certificateToken: safeToken }, include: { form: { include: { event: { include: { organisation: { select: { name: true } } } } } }, rsvp: { include: { user: { select: { name: true } } } } } });
  // A token is issued only inside a certificate-mode submission transaction.
  // Later form-mode changes must not revoke an already issued certificate.
  if (!response || !response.certificateToken || !response.rsvp || response.rsvp.status !== "CONFIRMED") notFound();
  const attendee = response.rsvp.user?.name?.trim() || response.rsvp.guestName?.trim() || response.rsvp.guestEmail?.split("@")[0] || "Participant";
  const template = parseCertificateTemplate(response.certificateTemplate);
  const event = response.form.event;
  const values = certificateMergeValues({ name: attendee, eventTitle: event.title, eventStart: event.startDateTime, timeZone: event.timezone, organisationName: event.organisation.name, issuedAt: response.submittedAt });
  // Everything that goes into the image is in the key, so an edited name or
  // design renders anew; repeated downloads of the same certificate do not.
  const key = renderCacheKey({ template, values, organisationId: event.organisationId });
  const jpeg = await cachedRender("certificate", key, CERTIFICATE_CACHE, () => template ? renderCustomCertificate(template, values, event.organisationId) : renderDefaultCertificate(values));
  return new Response(new Uint8Array(jpeg), { headers: { "Content-Type": "image/jpeg", "Content-Disposition": `attachment; filename="${filename(response.form.event.title)}-certificate.jpg"`, "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
}
