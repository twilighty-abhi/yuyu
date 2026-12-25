import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { hasRecentAuthentication } from "@/lib/reauth";
import { startGoogleSheetsConnect } from "@/lib/core/googleSheetsConnect";
import { connectRedirect } from "@/lib/integrations/google/routeResponse";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/integrations/google-sheets/start?organisation=<slug>[&reconnect=<id>]
 * (docs/INTEGRATIONS.md, "Google Sheets"): Settings → Integrations'
 * **Connect Google Sheets** and **Connect again** links. Checks and the state
 * live in lib/core/googleSheetsConnect.ts; this sends the browser to Google's
 * consent screen with the sealed state cookie, or back to the settings page
 * with a result code. Only a navigation from Yuyu itself (or typed) may start
 * it.
 */
export async function GET(request: Request) {
  const site = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (site && site !== "same-origin" && site !== "none") {
    return new NextResponse("Forbidden.", { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const session = await auth();
  const query = Object.fromEntries(new URL(request.url).searchParams);
  const step = await startGoogleSheetsConnect({ userId: session?.user?.id ?? null, recentSignIn: await hasRecentAuthentication() }, query);
  return connectRedirect(request, step);
}
