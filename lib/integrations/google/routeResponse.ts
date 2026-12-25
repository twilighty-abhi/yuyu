import "server-only";

import { NextResponse } from "next/server";
import { configuredPublicOrigin } from "@/lib/sameOriginGuard";
import type { GoogleConnectStep } from "@/lib/core/googleSheetsConnect";
import { GOOGLE_SHEETS_STATE_COOKIE, GOOGLE_SHEETS_STATE_COOKIE_PATH, GOOGLE_SHEETS_STATE_MAX_AGE_SECONDS } from "@/lib/integrations/google/state";

/*
 * The redirect the Google Sheets connect routes answer with
 * (docs/INTEGRATIONS.md, "Google Sheets"). Same-origin paths are resolved
 * against the canonical public origin, never a request header; Google's
 * consent URL is absolute. The state cookie is HttpOnly, scoped to the Google
 * Sheets routes, SameSite=Lax (Google's redirect back is a top-level GET) and
 * Secure on an HTTPS address; the callback always clears it.
 */

/** Secure whenever the public address is HTTPS (as Auth.js decides for its own cookies), and always in production without one. */
function secureCookie() {
  const origin = configuredPublicOrigin();
  return origin ? origin.startsWith("https://") : process.env.NODE_ENV === "production";
}

function cookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: secureCookie(),
    path: GOOGLE_SHEETS_STATE_COOKIE_PATH,
    maxAge,
  };
}

export function connectRedirect(request: Request, step: GoogleConnectStep, options: { clearState?: boolean } = {}) {
  const target = step.redirect.startsWith("https://") ? step.redirect : new URL(step.redirect, configuredPublicOrigin() ?? new URL(request.url).origin).toString();
  const response = NextResponse.redirect(target, 303);
  response.headers.set("Cache-Control", "no-store");
  // The callback URL carries Google's one-time code: never send it on as a referrer.
  response.headers.set("Referrer-Policy", "no-referrer");
  if (step.state) response.cookies.set(GOOGLE_SHEETS_STATE_COOKIE, step.state, cookieOptions(GOOGLE_SHEETS_STATE_MAX_AGE_SECONDS));
  else if (options.clearState) response.cookies.set(GOOGLE_SHEETS_STATE_COOKIE, "", cookieOptions(0));
  return response;
}
