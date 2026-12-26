import { after } from "next/server";
import { auth } from "@/lib/auth";
import { resolveSponsorOutTarget } from "@/lib/sponsorOutTarget";
import { recordSponsorClick } from "@/lib/sponsorStats";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

const COMMON_HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };

/**
 * A sponsor's website link on the public event page, counted for the sponsor
 * report (docs/SPONSOR_PORTAL.md, "Report"). Answers a 302 to the sponsor's
 * website when the event page would show that link to this visitor, and one
 * plain 404 for everything else (a malformed or unknown id, a hidden sponsor,
 * a draft, unreleased or invite-only event, the Partners section turned
 * off). The click is counted after the response, never for organisers, and
 * only as a number: nothing about the visitor is stored. Never cached, so
 * every click reaches the server.
 */
export async function GET(request: Request, context: RouteContext) {
  const { id } = await context.params;
  const session = await auth();
  let target: Awaited<ReturnType<typeof resolveSponsorOutTarget>> = null;
  try {
    target = await resolveSponsorOutTarget(id, session?.user?.id ?? null);
  } catch {
    console.error("[sponsor out] could not resolve a sponsor link");
    return new Response("Internal Server Error", { status: 500, headers: COMMON_HEADERS });
  }
  if (!target) return new Response(null, { status: 404, headers: COMMON_HEADERS });
  if (target.countable) {
    const { sponsorId } = target;
    const headers = new Headers(request.headers);
    after(() => recordSponsorClick(sponsorId, headers));
  }
  return new Response(null, { status: 302, headers: { ...COMMON_HEADERS, Location: target.url } });
}
