import { cookies } from "next/headers";
import { auth } from "@/lib/auth";
import { completeNotionOAuth } from "@/lib/core/notionIntegration";
import { NOTION_OAUTH_COOKIE, NOTION_OAUTH_COOKIE_PATH } from "@/lib/integrations/notion/oauth";

/*
 * GET /api/integrations/notion/callback: where Notion sends the member after
 * **Connect with Notion** (docs/INTEGRATIONS.md, "Notion"). The state cookie
 * is used once and cleared whatever happens; lib/core/notionIntegration.ts
 * checks it, the member, their sign-in and permission, then saves the
 * connection. The answer is always a redirect into the dashboard, without
 * the code in any later Referer, and never cached.
 */

export const dynamic = "force-dynamic";

function siteBase(request: Request): string {
  return process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") || new URL(request.url).origin;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const jar = await cookies();
  const stateCookie = jar.get(NOTION_OAUTH_COOKIE)?.value;
  jar.set(NOTION_OAUTH_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: NOTION_OAUTH_COOKIE_PATH, maxAge: 0 });

  const session = await auth();
  const authenticatedAt = (session as (typeof session & { authenticatedAt?: number }) | null)?.authenticatedAt;
  const result = await completeNotionOAuth({
    userId: session?.user?.id ?? null,
    authenticatedAt: typeof authenticatedAt === "number" ? authenticatedAt : null,
    stateCookie,
    code: url.searchParams.get("code"),
    state: url.searchParams.get("state"),
    error: url.searchParams.get("error"),
  });
  return new Response(null, {
    status: 303,
    headers: { Location: `${siteBase(request)}${result.path}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}
