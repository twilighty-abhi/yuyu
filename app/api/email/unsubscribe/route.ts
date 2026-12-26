import { readBoundedText } from "@/lib/boundedBody";
import { unsubscribeWithToken } from "@/lib/core/emailPreferences";
import { emailPreferencesPath } from "@/lib/email/unsubscribeLinks";
import { isUnsubscribeTokenShape } from "@/lib/email/unsubscribeToken";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
 * One-click unsubscribe (RFC 8058, docs/EMAIL_PREFERENCES.md). Every
 * non-essential email's `List-Unsubscribe` header points here with its token
 * in `?token=`; mail apps POST `List-Unsubscribe=One-Click` to it from their
 * own servers, so there is no login, cookie or same-origin check: the
 * token is the authorisation. A token may also come in the body (`token`
 * form field or JSON property) for forms that post here.
 *
 * - Idempotent, and the same 200 answer for every valid token of a category,
 *   whatever it changed (organisation-announcements tokens say the follow
 *   ended too); one 400 for anything else. The answer never says whether the
 *   address, organisation or event exists.
 * - Rate limited per client address. Mail providers share addresses, so the
 *   bucket is wide, and it counts in memory when Redis is down rather than
 *   refusing: an unsubscribe must not be lost to an outage. proxy.ts does the
 *   same for the global API bucket on this path.
 * - GET never changes anything (link scanners follow links): it forwards a
 *   person who opened the address to the preferences page.
 *
 * The token is never logged.
 */

const MAX_BODY_BYTES = 4_096;

const NO_STORE = { "Cache-Control": "no-store" } as const;

function json(body: Record<string, unknown>, status: number) {
  return Response.json(body, { status, headers: NO_STORE });
}

const UNSUBSCRIBED_MESSAGE = "You're unsubscribed. You can change this at any time from the link in the email.";
// An organisation-announcements opt-out also ends the follow (docs/FOLLOWERS.md).
const UNFOLLOWED_MESSAGE = "You're unsubscribed and no longer follow this organisation. To get its announcements again, follow it from its page.";

const invalid = () => json({ error: "This unsubscribe link is not valid." }, 400);

async function tokenFrom(request: Request): Promise<string | null> {
  const query = new URL(request.url).searchParams.get("token");
  if (query) return query;
  const read = await readBoundedText(request, MAX_BODY_BYTES);
  if (!("text" in read) || !read.text) return null;
  const type = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (type.includes("application/json")) {
    try {
      const body: unknown = JSON.parse(read.text);
      return body && typeof body === "object" && typeof (body as { token?: unknown }).token === "string" ? (body as { token: string }).token : null;
    } catch {
      return null;
    }
  }
  return new URLSearchParams(read.text).get("token");
}

export async function POST(request: Request) {
  if (!(await checkRateLimitById("emailUnsubscribe", `ip:${getClientIpFromHeaders(request.headers)}`, { memoryWhenUnavailable: true }))) {
    return json({ error: "Too many requests. Please try again shortly." }, 429);
  }
  const token = await tokenFrom(request);
  if (!isUnsubscribeTokenShape(token)) return invalid();
  const result = await unsubscribeWithToken(token);
  if (!result.ok) return invalid();
  return json({ ok: true, message: result.endedFollow ? UNFOLLOWED_MESSAGE : UNSUBSCRIBED_MESSAGE }, 200);
}

/** The public address for redirects: the configured base URL, never a Host header the client chose. */
function siteBase(request: Request): string {
  return process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") || new URL(request.url).origin;
}

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token");
  if (!isUnsubscribeTokenShape(token)) return invalid();
  return new Response(null, { status: 303, headers: { ...NO_STORE, Location: `${siteBase(request)}${emailPreferencesPath(token)}`, "Referrer-Policy": "no-referrer" } });
}
