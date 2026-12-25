import { auth } from "@/lib/auth";
import { loadSponsorFileForUser } from "@/lib/core/sponsorPortal";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ eventId: string; submissionId: string }> };

const NOT_FOUND_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/** RFC 6266 filename: an ASCII fallback plus the UTF-8 name. The name is already reduced to safe characters. */
function contentDisposition(fileName: string) {
  const ascii = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * Event page · Sponsors: download a file a sponsor sent for a deliverable
 * (docs/SPONSOR_PORTAL.md). Only for someone holding MANAGE_SPONSORS on the
 * event (organisation owners and admins included); every refusal, an unknown
 * id and another event's or organisation's file are the same empty 404.
 * Always an attachment with a sandbox CSP and no sniffing, so a file (an SVG,
 * say) is never rendered as a page on this site.
 */
export async function GET(_request: Request, context: RouteContext) {
  const session = await auth();
  const { eventId, submissionId } = await context.params;
  let file: Awaited<ReturnType<typeof loadSponsorFileForUser>> = null;
  try {
    file = await loadSponsorFileForUser(session?.user?.id ?? null, eventId, submissionId);
  } catch {
    console.error("[sponsor files] could not read a deliverable file");
    return new Response("Internal Server Error", { status: 500, headers: NOT_FOUND_HEADERS });
  }
  if (!file) return new Response(null, { status: 404, headers: NOT_FOUND_HEADERS });
  return new Response(Uint8Array.from(file.body).buffer, {
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": contentDisposition(file.fileName),
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "private, no-store",
    },
  });
}
