import { cookies } from "next/headers";
import { auth } from "@/lib/auth";
import { completeGoogleSheetsConnect } from "@/lib/core/googleSheetsConnect";
import { connectRedirect } from "@/lib/integrations/google/routeResponse";
import { GOOGLE_SHEETS_STATE_COOKIE } from "@/lib/integrations/google/state";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/integrations/google-sheets/callback (docs/INTEGRATIONS.md,
 * "Google Sheets"): the OAuth redirect URI registered on the instance Google
 * client. Accepts Google's answer only for the browser, member and state the
 * start route sealed in its cookie, within ten minutes, then clears the
 * cookie and returns to Settings → Integrations with a result code.
 */
export async function GET(request: Request) {
  const session = await auth();
  const sealed = (await cookies()).get(GOOGLE_SHEETS_STATE_COOKIE)?.value;
  const query = Object.fromEntries(new URL(request.url).searchParams);
  const step = await completeGoogleSheetsConnect(session?.user?.id ?? null, sealed, query);
  return connectRedirect(request, step, { clearState: true });
}
