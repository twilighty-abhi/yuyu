/*
 * Cross-site request guard for state-changing route handlers that act on a
 * browser cookie (the Auth.js session, the venue station proof) or that only
 * the application's own pages are meant to call.
 *
 * Server Actions and Auth.js bring their own origin/CSRF checks; plain route
 * handlers do not, so without this a cross-site page could send them a
 * "simple" request (a form or `text/plain` POST, no preflight) and the only
 * thing in the way would be the cookie's SameSite attribute.
 *
 * Requests without `Origin` and `Sec-Fetch-Site` are not refused: browsers
 * always send `Origin` on a cross-origin POST, so such a request comes from a
 * non-browser client (the mobile apps, curl, tests), which carries no ambient
 * browser cookie.
 */

/**
 * Origin of the configured public URL. Never derived from request headers:
 * `X-Forwarded-Host` and friends can be supplied by the client.
 */
export function configuredPublicOrigin(): string | null {
  for (const value of [process.env.NEXT_PUBLIC_BASE_URL, process.env.AUTH_URL]) {
    const origin = parseOrigin(value);
    if (origin) return origin;
  }
  return null;
}

function parseOrigin(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * False when the browser says the request was started by another origin.
 *
 * 1. `Sec-Fetch-Site` is set by the browser and cannot be set by page script,
 *    so when present it decides: only `same-origin` passes (`same-site`, a
 *    sibling subdomain, does not).
 * 2. Otherwise `Origin`, when present, must equal the configured public
 *    origin (`NEXT_PUBLIC_BASE_URL`, else `AUTH_URL`). Outside production the
 *    request's own `Host` is accepted as well, so a development server opened
 *    through a LAN address keeps working.
 * 3. Neither header: not a browser request, allowed.
 */
export function isSameOriginMutation(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (site) return site === "same-origin";

  const rawOrigin = request.headers.get("origin");
  if (rawOrigin === null || rawOrigin.trim() === "") return true;
  const origin = parseOrigin(rawOrigin);
  if (!origin) return false; // "null" (sandboxed frame, opaque origin) or malformed

  if (origin === configuredPublicOrigin()) return true;
  if (process.env.NODE_ENV !== "production") {
    const host = request.headers.get("host")?.trim().toLowerCase();
    if (host && new URL(origin).host === host) return true;
  }
  return false;
}

/** `application/json`, with or without parameters such as `charset`. */
export function hasJsonContentType(request: Request): boolean {
  const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function refusal(error: string, status: number) {
  return Response.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * Guard for a JSON route handler that changes state. Returns a ready
 * response (403 for a cross-site request, 415 when the body is not declared
 * as JSON) or `null` when the request may proceed. Call it before reading the
 * body. Requiring `application/json` means a cross-origin page cannot send
 * the request without a CORS preflight, which this application never grants.
 */
export function refuseCrossSiteJsonMutation(request: Request): Response | null {
  if (!isSameOriginMutation(request)) return refusal("This request could not be verified. Reload the page and try again.", 403);
  if (!hasJsonContentType(request)) return refusal("Send this request as JSON.", 415);
  return null;
}
