import { withApiMonitoring } from "@/lib/apiMonitor";
import { readBoundedJson } from "@/lib/boundedBody";
import { confirmFollowWithToken } from "@/lib/core/followers";
import { isFollowTokenShape } from "@/lib/followers/rules";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
 * Confirms a follow (docs/FOLLOWERS.md): `{ token }` from the button on
 * /follow/confirm/{token}. Opening the link changes nothing (mail scanners
 * open links); only this POST does. The token is the only authorisation and
 * is never logged. One 400 answer for every link that doesn't work (used,
 * replaced, expired or unknown).
 */

const MAX_BODY_BYTES = 1_024;
const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } as const;

function json(body: Record<string, unknown>, status: number) {
  return Response.json(body, { status, headers: NO_STORE });
}

const INVALID = "This link has expired or has already been used.";

export const POST = withApiMonitoring("POST /api/follow/confirm", async (request: Request) => {
  const refused = refuseCrossSiteJsonMutation(request);
  if (refused) return refused;
  if (!(await checkRateLimitById("followConfirm", `ip:${getClientIpFromHeaders(request.headers)}`))) {
    return json({ ok: false, error: "Too many requests. Please try again shortly." }, 429);
  }
  const read = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!("value" in read)) return json({ ok: false, error: INVALID }, 400);
  const token = read.value && typeof read.value === "object" ? (read.value as { token?: unknown }).token : null;
  if (!isFollowTokenShape(token)) return json({ ok: false, error: INVALID }, 400);
  const result = await confirmFollowWithToken(token);
  if (!result.ok) return json({ ok: false, error: INVALID }, 400);
  return json({ ok: true, organisation: result.organisation }, 200);
});
