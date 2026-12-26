import { readBoundedText } from "@/lib/boundedBody";
import { isSameOriginMutation } from "@/lib/sameOriginGuard";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { pageViewBodySchema } from "@/lib/pageAnalytics/normalize";
import { recordPageView, recordSponsorSectionView } from "@/lib/pageAnalytics/record";
import { sponsorSectionViewSchema } from "@/lib/sponsorReport";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 2_048;

const noContent = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

/**
 * Only a same-origin `fetch` from this site's own pages: the browser marks it
 * `Sec-Fetch-Site: same-origin` and sends an `Origin` equal to the public base
 * URL (the same rule as `POST /api/client-errors`).
 */
function fromOwnPage(headers: Headers) {
  if (headers.get("sec-fetch-site") !== "same-origin") return false;
  const origin = headers.get("origin");
  if (!origin) return false;
  const base = process.env.NEXT_PUBLIC_BASE_URL?.trim();
  if (!base) return true;
  try {
    return new URL(base).origin === origin;
  } catch {
    return false;
  }
}

/**
 * One view of a live event's public page (docs/FEATURES.md, "Page visits"),
 * sent by `PageVisitBeacon`, or of a published event group's page
 * (docs/EVENT_GROUPS.md, "Page visits"), sent by `GroupPageVisitBeacon`, or
 * of the event page's Partners section (`{ e, k: "sponsors" }`, the sponsor
 * report in docs/SPONSOR_PORTAL.md), sent by `SponsorSectionBeacon`. The
 * answer is always an empty 204, whether the view was counted or not, so the
 * endpoint reveals nothing about an event or group. The body is exactly one
 * of the event id (`e`) or the group id (`g`), the referring host name (never
 * a URL), and the link's utm values; no cookie is read or set. Requests that are not a
 * same-origin browser fetch, too large, rate limited, malformed, from a
 * crawler, or with Global Privacy Control / Do Not Track are not counted.
 */
export async function POST(request: Request) {
  if (!isSameOriginMutation(request) || !fromOwnPage(request.headers)) return noContent();
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return noContent();
  if (!(await checkRateLimitById("pageView", `ip:${getClientIpFromHeaders(request.headers)}`))) return noContent();

  let body: unknown;
  try {
    const read = await readBoundedText(request, MAX_BODY_BYTES);
    if (!("text" in read)) return noContent();
    body = JSON.parse(read.text);
  } catch {
    return noContent();
  }
  // The Partners section came into view (the sponsor report): `{ e, k: "sponsors" }`.
  const section = sponsorSectionViewSchema.safeParse(body);
  if (section.success) {
    await recordSponsorSectionView(section.data.e, request.headers);
    return noContent();
  }
  const parsed = pageViewBodySchema.safeParse(body);
  if (!parsed.success) return noContent();
  await recordPageView(parsed.data, request.headers);
  return noContent();
}
