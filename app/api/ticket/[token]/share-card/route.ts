import { loadAttendeeShareCard } from "@/lib/shareKitData";
import { shareKitResponse } from "@/lib/og/shareKitRender";
import { getClientIpFromHeaders } from "@/lib/rateLimit";
import { parseShareKitFormat } from "@/lib/shareKits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRIVATE_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };

function notFound() {
  return new Response(null, { status: 404, headers: PRIVATE_HEADERS });
}

/**
 * GET /api/ticket/:token/share-card?format=square|story|landscape[&name=1][&download=1]
 * A guest's "I'm going" card (docs/FEATURES.md, "Share kits"), offered on
 * their ticket page. The ticket token only finds the registration: the image
 * never contains it or the QR code, and shows the guest's name only with
 * `name=1`. Private and never cached, like the ticket download.
 */
export async function GET(request: Request, context: RouteContext<"/api/ticket/[token]/share-card">) {
  const { token } = await context.params;
  const safeToken = token.trim();
  const url = new URL(request.url);
  const format = parseShareKitFormat(url.searchParams.get("format"));
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(safeToken) || !format) return notFound();
  const source = await loadAttendeeShareCard(safeToken, url.searchParams.get("name") === "1");
  if (!source) return notFound();
  return shareKitResponse(source, {
    format,
    download: url.searchParams.get("download") === "1",
    cacheControl: "private, no-store",
    headers: { "Referrer-Policy": "no-referrer" },
    clientIp: getClientIpFromHeaders(request.headers),
  });
}
