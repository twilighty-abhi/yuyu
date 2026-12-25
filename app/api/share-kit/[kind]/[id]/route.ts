import { loadShareKitCard } from "@/lib/shareKitData";
import { shareKitResponse } from "@/lib/og/shareKitRender";
import { getClientIpFromHeaders } from "@/lib/rateLimit";
import { isShareKitKind, isShareKitRecordId, parseShareKitFormat } from "@/lib/shareKits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The same empty 404 for every refusal: an unknown kind, id or format, a
 * draft or hidden speaker or sponsor, an unpublished, unreleased or
 * invite-only event, and an event whose kits are turned off. Nothing in it
 * tells those apart.
 */
function notFound() {
  return new Response(null, { status: 404, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

/**
 * GET /api/share-kit/{speaker|sponsor}/:id?format=square|story|landscape[&download=1]
 * A published speaker's or sponsor's share kit image (docs/FEATURES.md,
 * "Share kits"). Public and unauthenticated: it shows only what the public
 * event page already shows.
 */
export async function GET(request: Request, context: RouteContext<"/api/share-kit/[kind]/[id]">) {
  const { kind, id } = await context.params;
  const url = new URL(request.url);
  const format = parseShareKitFormat(url.searchParams.get("format"));
  if (!isShareKitKind(kind) || !isShareKitRecordId(id) || !format) return notFound();
  const source = await loadShareKitCard(kind, id);
  if (!source) return notFound();
  return shareKitResponse(source, {
    format,
    download: url.searchParams.get("download") === "1",
    // Brief, so turning kits off or unpublishing takes effect within minutes.
    cacheControl: "public, max-age=300",
    clientIp: getClientIpFromHeaders(request.headers),
  });
}
