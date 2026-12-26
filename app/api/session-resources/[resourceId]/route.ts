import { loadPublicSessionSlides } from "@/lib/core/speakerSlidesPublic";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { SLIDES_NOT_FOUND_HEADERS, slidesAttachment, slidesNotFound } from "@/lib/slidesResponse";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type SessionResourceRouteContext = { params: Promise<{ resourceId: string }> };

/**
 * A session page's slides download (docs/SPEAKER_PORTAL.md): only slides an
 * organiser chose to show, on a published session of an event whose page
 * the visitor may see (the event page's own rule, invitations included).
 * Everything else is the same empty 404. Each download reads a whole file
 * (up to 25 MB), so it has its own per-address bucket, checked before any
 * read. Nothing is cached: an organiser may hide the slides at any time.
 */
export async function GET(request: Request, context: SessionResourceRouteContext) {
  const { resourceId } = await context.params;
  if (!(await checkRateLimitById("slidesDownload", `ip:${getClientIpFromHeaders(request.headers)}`))) {
    return new Response("Too many downloads. Try again shortly.", { status: 429, headers: { ...SLIDES_NOT_FOUND_HEADERS, "Retry-After": "60" } });
  }
  let file: Awaited<ReturnType<typeof loadPublicSessionSlides>> = null;
  try {
    file = await loadPublicSessionSlides(resourceId);
  } catch {
    console.error("[session slides] could not read a slides file");
    return new Response("Internal Server Error", { status: 500, headers: SLIDES_NOT_FOUND_HEADERS });
  }
  return file ? slidesAttachment(file, "public") : slidesNotFound();
}
