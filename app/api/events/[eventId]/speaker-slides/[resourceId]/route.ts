import { auth } from "@/lib/auth";
import { loadSpeakerSlidesForUser } from "@/lib/core/speakerPortal";
import { SLIDES_NOT_FOUND_HEADERS, slidesAttachment, slidesNotFound } from "@/lib/slidesResponse";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type SlidesRouteContext = { params: Promise<{ eventId: string; resourceId: string }> };

/**
 * Event page · Speakers: download a speaker's slides, shown or not
 * (docs/SPEAKER_PORTAL.md). Only for someone holding MANAGE_SPEAKERS on the
 * event (organisation owners and admins included); every refusal, an unknown
 * id and another event's or organisation's file are the same empty 404.
 */
export async function GET(_request: Request, context: SlidesRouteContext) {
  const session = await auth();
  const { eventId, resourceId } = await context.params;
  let file: Awaited<ReturnType<typeof loadSpeakerSlidesForUser>> = null;
  try {
    file = await loadSpeakerSlidesForUser(session?.user?.id ?? null, eventId, resourceId);
  } catch {
    console.error("[speaker slides] could not read a slides file");
    return new Response("Internal Server Error", { status: 500, headers: SLIDES_NOT_FOUND_HEADERS });
  }
  return file ? slidesAttachment(file, "private") : slidesNotFound();
}
