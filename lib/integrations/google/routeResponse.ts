import "server-only";

import { NextResponse } from "next/server";
import { configuredPublicOrigin } from "@/lib/sameOriginGuard";
import type { GoogleConnectStep } from "@/lib/core/googleSheetsConnect";
import { GOOGLE_SHEETS_STATE_COOKIE, GOOGLE_SHEETS_STATE_COOKIE_PATH, GOOGLE_SHEETS_STATE_MAX_AGE_SECONDS } from "@/lib/integrations/google/state";

/*
 * The redirect the Google Sheets connect routes answer with
 * (docs/INTEGRATIONS.md, "Google Sheets"): Google's consent URL, or one of
 * Yuyu's own paths as a relative Location (never built from a request
 * header). The state cookie is HttpOnly, scoped to the Google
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

export function connectRedirect(step: GoogleConnectStep, options: { clearState?: boolean } = {}) {
  // Google's consent URL is absolute; Yuyu's own pages are sent as a relative
  // Location, so the browser stays on the address it is using.
  const sameOrigin = step.redirect.startsWith("/") && !step.redirect.startsWith("//");
  if (!sameOrigin && !step.redirect.startsWith("https://accounts.google.com/")) throw new Error("Refusing an unexpected connect redirect.");
  const response = new NextResponse(null, { status: 303, headers: { Location: step.redirect } });
  response.headers.set("Cache-Control", "no-store");
  // The callback URL carries Google's one-time code: never send it on as a referrer.
  response.headers.set("Referrer-Policy", "no-referrer");
  if (step.state) response.cookies.set(GOOGLE_SHEETS_STATE_COOKIE, step.state, cookieOptions(GOOGLE_SHEETS_STATE_MAX_AGE_SECONDS));
  else if (options.clearState) response.cookies.set(GOOGLE_SHEETS_STATE_COOKIE, "", cookieOptions(0));
  return response;
}
