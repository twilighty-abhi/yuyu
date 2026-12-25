"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { hasRecentAuthentication } from "@/lib/reauth";
import { connectNotionWithToken, startNotionOAuth, type NotionConnectActor } from "@/lib/core/notionIntegration";
import { NOTION_OAUTH_COOKIE, NOTION_OAUTH_COOKIE_PATH, NOTION_OAUTH_MAX_AGE_SECONDS } from "@/lib/integrations/notion/oauth";
import type { ActionResult } from "./org";

/**
 * Connecting Notion (docs/INTEGRATIONS.md, "Notion"). Authorisation, the
 * recent sign-in, validation, the Notion checks and saving live in
 * lib/core/notionIntegration.ts; these read the session, set the OAuth state
 * cookie and refresh the settings pages.
 */

async function actor(): Promise<NotionConnectActor> {
  const session = await auth();
  const authenticatedAt = (session as (typeof session & { authenticatedAt?: number }) | null)?.authenticatedAt;
  return { userId: session?.user?.id ?? null, recentSignIn: await hasRecentAuthentication(), authenticatedAt: typeof authenticatedAt === "number" ? authenticatedAt : null };
}

/** Returns Notion's authorize URL; the browser goes there next. */
export async function startNotionOAuthAction(input: unknown): Promise<ActionResult<{ authorizeUrl: string }>> {
  const result = await startNotionOAuth(await actor(), input);
  if (!result.ok) return result;
  (await cookies()).set(NOTION_OAUTH_COOKIE, result.data!.stateCookie, {
    httpOnly: true,
    // Lax: the cookie must come back on Notion's top-level redirect to the callback.
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: NOTION_OAUTH_COOKIE_PATH,
    maxAge: NOTION_OAUTH_MAX_AGE_SECONDS,
  });
  return { ok: true, data: { authorizeUrl: result.data!.authorizeUrl } };
}

export async function connectNotionWithTokenAction(input: unknown): Promise<ActionResult<{ connectionId: string }>> {
  const result = await connectNotionWithToken(await actor(), input);
  if (result.ok) {
    const slug = input && typeof input === "object" ? (input as { organisationSlug?: unknown }).organisationSlug : null;
    if (typeof slug === "string" && slug) {
      revalidatePath(`/dashboard/${slug}/settings`);
      revalidatePath(`/dashboard/${slug}/settings/integrations`);
    }
  }
  return result;
}
