import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { parseNowScreenFilters } from "@/lib/nowScreen";
import { emptyNowScreenResponse, loadNowScreenData, nowScreenJsonResponse, resolveNowScreenEvent } from "@/lib/nowScreenServer";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The "Now and next" screen's data for `/{orgSlug}/{eventSlug}/now`
 * (docs/FEATURES.md). Same visibility as the event page; answers 304 to a
 * matching `If-None-Match`. Programme fields only, never people or links.
 */
export async function GET(request: Request, context: { params: Promise<{ orgSlug: string; eventSlug: string }> }) {
  if (!(await checkRateLimitById("nowScreen", `ip:${getClientIpFromHeaders(request.headers)}`, { memoryWhenUnavailable: true }))) {
    return emptyNowScreenResponse(429);
  }
  const { orgSlug, eventSlug } = await context.params;
  const resolved = await resolveNowScreenEvent(orgSlug, eventSlug);
  if (!resolved) return emptyNowScreenResponse(404);
  const data = await loadNowScreenData(resolved.event.id, parseNowScreenFilters(new URL(request.url).searchParams));
  if (!data) return emptyNowScreenResponse(404);
  return nowScreenJsonResponse(request, data);
}
