import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { parseNowScreenFilters } from "@/lib/nowScreen";
import { emptyNowScreenResponse, loadNowScreenData, nowScreenJsonResponse, resolveDisplayLinkEvent } from "@/lib/nowScreenServer";
import { isDisplayTokenShape } from "@/lib/nowScreenToken";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The "Now and next" screen's data behind a display link (`/display/{token}`,
 * docs/FEATURES.md). The token is a bearer capability: it is checked against
 * its stored digest only and never logged or echoed. Unknown, revoked and
 * malformed tokens, and events that aren't live, are the same 404.
 */
export async function GET(request: Request, context: { params: Promise<{ token: string }> }) {
  const { token } = await context.params;
  if (!isDisplayTokenShape(token)) return emptyNowScreenResponse(404);
  if (!(await checkRateLimitById("nowScreen", `ip:${getClientIpFromHeaders(request.headers)}`, { memoryWhenUnavailable: true }))) {
    return emptyNowScreenResponse(429);
  }
  const resolved = await resolveDisplayLinkEvent(token);
  if (!resolved) return emptyNowScreenResponse(404);
  const data = await loadNowScreenData(resolved.event.id, parseNowScreenFilters(new URL(request.url).searchParams));
  if (!data) return emptyNowScreenResponse(404);
  return nowScreenJsonResponse(request, data);
}
