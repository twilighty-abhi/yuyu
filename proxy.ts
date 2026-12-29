import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import crypto from "crypto";
import { checkRateLimit, checkRateLimitById, getClientIp, notePageLimitRefusal, type RateLimitOptions } from "@/lib/rateLimit";
import { verifiedRateLimitIdentity } from "@/lib/rateLimitIdentity";
import { isSessionCookieName } from "@/lib/sessionCookieName";
import { CHECK_IN_STATION_COOKIE } from "@/lib/stationProofSignature";
import { calendarFeedRewrite } from "@/lib/calendarPaths";
import { insecureTestModeEnabled } from "@/scripts/transport-relaxations.mjs";

function tooMany(apiV1 = false, mobile = false) {
  return NextResponse.json(
    mobile
      ? { ok: false, error: { code: "RATE_LIMITED", message: "Too many requests. Try again later." } }
      : apiV1
      ? { error: { code: "RATE_LIMITED", message: "Too many requests. Try again later." } }
      : { error: "Too many requests. Try again later." },
    { status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" } },
  );
}

/** The MCP endpoint's refusals are JSON-RPC errors (docs/MCP.md, lib/mcp/handler.ts). */
function tooManyMcp() {
  return NextResponse.json(
    { jsonrpc: "2.0", id: null, error: { code: -32029, message: "Too many requests. Try again later.", data: { code: "RATE_LIMITED" } } },
    { status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" } },
  );
}

function tooManyText() {
  return new NextResponse("Too many requests. Try again later.", {
    status: 429,
    headers: { "Retry-After": "60", "Cache-Control": "no-store" },
  });
}

/**
 * What a page URL serves: reads (GET, HEAD), Server Actions and form posts
 * (POST), and OPTIONS, which Next answers itself. For any other method Next
 * would render the page as if it were a GET. (TRACE never reaches this code:
 * the runtime cannot represent it, so the edge has to refuse it.)
 */
const PAGE_METHODS = new Set(["GET", "HEAD", "POST", "OPTIONS"]);

function methodNotAllowed() {
  return new NextResponse("Method not allowed.", {
    status: 405,
    headers: { Allow: "GET, HEAD, POST, OPTIONS", "Cache-Control": "no-store" },
  });
}

function forbiddenOrigin() {
  return new NextResponse("Forbidden.", { status: 403, headers: { "Cache-Control": "no-store" } });
}

/**
 * Whether a Server Action (or other page POST) may run for this `Origin`.
 * Next's own check compares the origin with `X-Forwarded-Host`, which a proxy
 * may pass on from the client, and ignores the scheme. In production the
 * origin must instead be the canonical `NEXT_PUBLIC_BASE_URL` origin, or a
 * host listed in `ALLOWED_ACTION_ORIGINS` on the same scheme. A request
 * without `Origin` (no browser sends a cross-site POST without one) is left
 * to Next's check. The CI production-build test mode also accepts the
 * request's own host, because its browser uses a loopback address.
 */
function isAllowedActionOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  if (process.env.NODE_ENV !== "production") return true;
  let canonical: URL;
  try {
    canonical = new URL(process.env.NEXT_PUBLIC_BASE_URL ?? "");
  } catch {
    // Production start-up requires the canonical address; without it Next's check stands alone.
    return true;
  }
  if (origin === canonical.origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  const host = parsed.host.toLowerCase();
  if (parsed.protocol === canonical.protocol && allowedActionHosts().some((pattern) => hostMatches(host, pattern))) return true;
  const insecureCiTest = insecureTestModeEnabled();
  return insecureCiTest && host === (request.headers.get("host") ?? "").toLowerCase();
}

/** `ALLOWED_ACTION_ORIGINS`: hosts in Next's `serverActions.allowedOrigins` form (`cdn.example.com`, `*.example.com`). */
function allowedActionHosts(): string[] {
  return (process.env.ALLOWED_ACTION_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function hostMatches(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return host === pattern;
}

function allowedEmbedAncestors() {
  return Array.from(new Set(
    (process.env.ALLOWED_EMBED_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .flatMap((value) => {
        try {
          const url = new URL(value);
          return url.origin === value && ["https:", "http:"].includes(url.protocol) ? [value] : [];
        } catch {
          return [];
        }
      }),
  ));
}

/**
 * Pages that must never be stored: those whose URL is itself the credential
 * (`/ticket/{token}`, `/team/{token}`, `/{org}/{event}/team/{joinToken}`,
 * `/submit/{token}`, `/attend/{token}`, `/crew/{token}`, `/display/{token}`, `/sponsor/{token}`, `/sponsor/booth/{code}`, `/speaker/{token}`, the counted `/out/sponsor/{id}` redirect, `/proposal/{token}`, `/{org}/{event}/door?k={key}`, `/email/preferences/{token}`, every event-group pass page under `/pass/`:
 * `/pass/{viewToken}` and `/pass/manage/{token}`), and the signed-in entrant's own project page
 * (`/account/submissions/{eventId}`, docs/HACKATHON.md) and speaker portal
 * (`/account/speaking/{speakerId}`, docs/SPEAKER_PORTAL.md).
 */
function isNoStorePage(pathname: string): boolean {
  return /^\/(?:ticket|team|submit|attend|crew|sponsor|speaker|proposal)\/[^/]+\/?$/.test(pathname)
    || /^\/[^/]+\/[^/]+\/team\/[^/]+\/?$/.test(pathname)
    || /^\/pass(?:\/|$)/.test(pathname)
    || /^\/account\/submissions\/[^/]+\/?$/.test(pathname)
    || /^\/account\/speaking\/[^/]+\/?$/.test(pathname)
    // The PIN venue check-in station: once unlocked it lists recent check-ins.
    || /^\/[^/]+\/[^/]+\/check-in\/?$/.test(pathname)
    // "Now and next" display links carry their token in the path.
    || /^\/display\/[^/]+\/?$/.test(pathname)
    // Email preferences links carry their unsubscribe token in the path.
    || /^\/email\/preferences\/[^/]+\/?$/.test(pathname)
    // Follow confirmation links (docs/FOLLOWERS.md) carry their token in the path.
    || /^\/follow\/confirm\/[^/]+\/?$/.test(pathname)
    // Guests' data request links (/my-data/{token}, docs/ACCOUNT_DELETION.md) carry their token in the path.
    || /^\/my-data\/[^/]+\/?$/.test(pathname)
    // Sponsor booth pages (docs/SPONSOR_PORTAL.md, "Leads") show the signed-in guest's own details.
    || /^\/sponsor\/booth\/[^/]+\/?$/.test(pathname)
    // Counted sponsor website redirects (docs/SPONSOR_PORTAL.md, "Report"):
    // every click must reach the server to be counted.
    || /^\/out\/sponsor\/[^/]+\/?$/.test(pathname)
    // Door registration links (?k=<key>) open a registration form.
    || /^\/[^/]+\/[^/]+\/door\/?$/.test(pathname)
    // Personal feedback links (?t=<ticket token>) and e-mailed certificate
    // links (?c=<signed claim>) carry a capability that the page renders.
    || /^\/[^/]+\/[^/]+\/feedback(?:\/certificate)?\/?$/.test(pathname)
    // Signed-in areas and the remaining capability links: organisation and
    // co-organiser invitations, password reset, email verification, a new
    // address's confirmation and the Keep my account link of a pending deletion.
    || /^\/(?:dashboard|account|super-admin|super-admin-mfa|join|reset-password|verify-email|confirm-email|keep-account|login)(?:\/|$)/.test(pathname)
    // The AI assistant consent screen (docs/MCP.md): signed in, and its
    // query names the assistant's address and PKCE challenge.
    || /^\/oauth\/authorize\/?$/.test(pathname);
}

/**
 * The Auth.js session cookie (lib/auth.ts), including its chunked form. A
 * signed-in request can render personalised HTML on any page, so it is never
 * stored either.
 */
function hasSessionCookie(request: NextRequest): boolean {
  return request.cookies.getAll().some(({ name }) => isSessionCookieName(name));
}

/**
 * Files served by name: the root metadata files, the service worker and the
 * `public/` folder (`public/brand` images also appear in emails). The landing
 * page alone loads dozens, so they don't count as page renders, and Next sets
 * their caching itself. Any other path, dotted or not, is a page or a
 * not-found render.
 */
function isPublicFile(pathname: string): boolean {
  return /^\/(?:robots\.txt|sitemap\.xml|manifest\.webmanifest|icon\.svg|apple-icon\.png|sw\.js|file\.svg|globe\.svg|next\.svg|vercel\.svg|window\.svg)$/.test(pathname)
    || /^\/(?:brand|landing|help)\/(?:[\w-][\w.-]*\/)*[\w-]+\.(?:png|svg|ttf|txt|webp|jpe?g)$/.test(pathname);
}

/** `/.well-known/` route handlers (app links, security.txt, OAuth metadata): not HTML, and each sets its own caching. */
function isWellKnownFile(pathname: string): boolean {
  return pathname.startsWith("/.well-known/");
}

/** Generated share images (`/{org}/{event}/opengraph-image`, `twitter-image`): rendered per request, cached by their route. */
function isMetadataImage(pathname: string): boolean {
  return /\/(?:opengraph|twitter)-image(?:-[\w-]+)?$/.test(pathname);
}

/** A request Next answers with the route tree only (parse-request-headers in Next), without rendering the page body. */
function isRouterPrefetch(request: NextRequest): boolean {
  return request.headers.get("rsc") === "1" && request.headers.get("next-router-prefetch") === "1";
}

/**
 * Anonymous requests: the per-IP bucket. Verified identities: their own
 * bucket, plus a per-IP ceiling ten times the anonymous one so one network
 * still can't send without bound.
 */
async function withinLimit(
  request: NextRequest,
  identity: string | null,
  anonymous: "global" | "action" | "page",
  verified: "globalVerified" | "actionVerified" | "pageVerified",
  options: RateLimitOptions = {},
) {
  if (!identity) return checkRateLimit(request, anonymous, options);
  const [own, network] = await Promise.all([
    checkRateLimitById(verified, identity, options),
    checkRateLimitById("verifiedIp", `ip:${getClientIp(request)}`, options),
  ]);
  return own && network;
}

/**
 * Page reads were never limited before the page buckets existed, so a Redis
 * outage must not turn every page into a 429: these buckets count in the
 * process while Redis is unavailable instead of failing closed.
 */
const PAGE_LIMIT_OPTIONS: RateLimitOptions = { memoryWhenUnavailable: true };

function badRequest() {
  return new NextResponse("Bad request.", { status: 400, headers: { "Cache-Control": "no-store" } });
}

/**
 * The path every decision below is made on: percent-decoded once (as Next
 * decodes it when it looks up a route, so `/%61pi/rsvp` is classified as the
 * API route it may reach) and lower-cased, so no spelling of a path skips a
 * limit or header meant for it. Null when the path cannot be decoded.
 */
function routingPath(rawPathname: string): string | null {
  try {
    const decoded = decodeURIComponent(rawPathname);
    // No route or slug contains a control character; a NUL byte would also reach
    // PostgreSQL, which refuses it with an error (a 500 and an ops alert) instead of
    // a plain miss. Treat such a path like an undecodable one.
    return CONTROL_CHARACTER.test(decoded) ? null : decoded.toLowerCase();
  } catch {
    return null;
  }
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/**
 * True when a query parameter name or value carries a NUL byte. PostgreSQL
 * text cannot hold one, so a search term such as `?q=a%00b` would fail the
 * query with a 500 (and an ops alert) rather than find nothing. Only NUL is
 * refused here: other control characters are legitimate in a query (a search
 * term may carry an encoded newline) and PostgreSQL stores them.
 */
function hasNulInQuery(searchParams: URLSearchParams): boolean {
  for (const [name, value] of searchParams) {
    if (name.includes("\u0000") || value.includes("\u0000")) return true;
  }
  return false;
}

export async function proxy(request: NextRequest) {
  const pathname = routingPath(request.nextUrl.pathname);
  if (pathname === null || hasNulInQuery(request.nextUrl.searchParams)) return badRequest();
  // Route handlers live under `/api/`. A page path that only starts with the
  // letters "api" (an organisation slug such as `apidays`) is a page and gets
  // the page headers and limits below.
  const isApiRoute = pathname === "/api" || pathname.startsWith("/api/");
  // Calendar feeds and .ics downloads (lib/calendarPaths.ts): served by route
  // handlers under /api/calendar/ with their own caching and content headers,
  // so they skip the page CSP, cache and render limits below. They take GET
  // and HEAD only, and have their own, wider per-address bucket because
  // calendar services fetch many feeds from a few shared addresses. The
  // token in /cal/{token}.ics is case-sensitive, so match the decoded path
  // with its case kept (routingPath above has already checked it decodes).
  const calendarTarget = isApiRoute ? null : calendarFeedRewrite(decodeURIComponent(request.nextUrl.pathname));
  if (calendarTarget) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new NextResponse("Method not allowed.", { status: 405, headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" } });
    }
    if (!(await checkRateLimit(request, "calendarFeed", PAGE_LIMIT_OPTIONS))) return tooManyText();
    const rewritten = NextResponse.rewrite(new URL(calendarTarget, request.url));
    rewritten.headers.set("X-Frame-Options", "DENY");
    return rewritten;
  }

  // Route handlers answer 405 themselves for methods they do not export.
  // Everything else is a page or a GET-only file: refuse PUT, DELETE, PATCH,
  // PROPFIND and the like before any limiter or render runs.
  if (!isApiRoute && !PAGE_METHODS.has(request.method)) return methodNotAllowed();

  // Only the dedicated, public embed route may be placed in another site's
  // frame. Every normal application page remains protected from clickjacking.
  const isEmbedPage = /^\/embed\/[^/]+\/[^/]+$/.test(pathname);
  const embedAncestors = isEmbedPage ? allowedEmbedAncestors() : [];

  // Every POST to a page is a Server Action (with or without JavaScript):
  // refuse a foreign Origin before anything else runs.
  if (request.method === "POST" && !isApiRoute && !isAllowedActionOrigin(request)) return forbiddenOrigin();

  // Server Actions post to page URLs, not /api. Apply one distributed ceiling
  // before any action-specific subject/IP limits run in the action itself.
  // A verified signed-in user or unlocked station is limited per user/device
  // under a wider per-IP ceiling, so many check-in desks on one venue network
  // don't throttle each other; anonymous requests keep the per-IP bucket.
  const isServerAction = request.method === "POST" && request.headers.has("next-action");
  const isLimitedApi = isApiRoute && pathname !== "/api/health";
  // Anonymous page renders are limited per address; a verified session or
  // station has its own wider bucket, so only look it up when such a cookie
  // is present.
  const isPageRead = !isApiRoute && (request.method === "GET" || request.method === "HEAD") && !isPublicFile(pathname);
  const mayBeVerified = hasSessionCookie(request) || request.cookies.has(CHECK_IN_STATION_COOKIE);
  const identity = isServerAction || isLimitedApi || (isPageRead && mayBeVerified) ? await verifiedRateLimitIdentity(request) : null;
  if (isServerAction) {
    if (!(await withinLimit(request, identity, "action", "actionVerified"))) return tooMany();
  }

  if (isPageRead) {
    // The router prefetches linked pages; Next answers those with the route
    // tree only, so they have their own, wider ceiling instead of using up
    // the visitor's page allowance. A verified session or station gets a
    // generous bucket of its own under the per-IP verified ceiling, so a
    // throwaway account does not lift the limit altogether.
    const prefetch = isRouterPrefetch(request);
    if (identity) {
      const allowed = prefetch
        ? await checkRateLimitById("pagePrefetch", identity, PAGE_LIMIT_OPTIONS)
        : await withinLimit(request, identity, "page", "pageVerified", PAGE_LIMIT_OPTIONS);
      if (!allowed) return tooManyText();
    } else if (!(await checkRateLimit(request, prefetch ? "pagePrefetch" : "page", PAGE_LIMIT_OPTIONS))) {
      if (!prefetch) notePageLimitRefusal(getClientIp(request));
      return tooManyText();
    }
  }

  if (pathname === "/discover" && !isRouterPrefetch(request)) {
    if (!(await checkRateLimit(request, "search"))) return tooManyText();
  }

  // Liveness must not depend on Redis. Readiness remains protected because a
  // failed distributed limiter means the application is not fully ready.
  if (isLimitedApi) {
    // One-click unsubscribe (RFC 8058) is posted once by a mail provider and
    // never retried, so a Redis outage counts it in memory instead of
    // refusing it; the route keeps its own wide per-address bucket.
    const globalOptions: RateLimitOptions = /^\/api\/email\/unsubscribe\/?$/.test(pathname) ? { memoryWhenUnavailable: true } : {};
    if (!(await withinLimit(request, identity, "global", "globalVerified", globalOptions))) {
      if (pathname === "/api/mcp") return tooManyMcp();
      return tooMany(pathname.startsWith("/api/v1"), pathname.startsWith("/api/mobile/"));
    }
  }

  // Mobile app sign-in shares the strict per-IP sign-in bucket with the web
  // (the credential verifier adds per-account limits). Mobile API requests are
  // bearer-authenticated route handlers: no cookies, CSRF or Server Action
  // origin checks apply, and nothing here redirects them.
  if ((pathname === "/api/mobile/v1/auth/login" || pathname === "/api/mobile/v1/auth/google") && request.method === "POST") {
    if (!(await checkRateLimit(request, "auth"))) return tooMany(false, true);
  }

  // Auth.js polls session, CSRF, and provider endpoints with GET requests.
  // Counting those reads against the strict sign-in bucket logs active users
  // out after a few tabs or routine session refreshes. Mutating auth requests
  // retain the dedicated protection; all reads remain under the global limit.
  if (pathname.startsWith("/api/auth") && request.method !== "GET") {
    if (!(await checkRateLimit(request, "auth"))) {
      return tooMany();
    }
  }

  if (pathname === "/api/uploads" && request.method !== "GET") {
    if (!(await checkRateLimit(request, "upload"))) {
      return tooMany();
    }
  }

  // POST /api/rsvp applies the sign-up limits itself (`rsvpIp` per address and
  // `rsvpEmail` per email, lib/rateLimit.ts), like the mobile RSVP route and
  // the web form. Counting the address here as well would halve them.

  if (pathname === "/api/search" && request.method === "GET") {
    if (!(await checkRateLimit(request, "search"))) {
      return tooMany();
    }
  }

  if (pathname === "/search") {
    if (!(await checkRateLimit(request, "search"))) {
      return tooManyText();
    }
  }

  if (isApiRoute) {
    const response = NextResponse.next();
    response.headers.set("X-Frame-Options", "DENY");
    return response;
  }

  const nonce = crypto.randomBytes(16).toString("base64");
  const isDevelopment = process.env.NODE_ENV === "development";
  const csp = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    `frame-ancestors ${isEmbedPage && embedAncestors.length > 0 ? embedAncestors.join(" ") : "'none'"}`,
    "frame-src https://maps.google.com https://www.google.com",
    "form-action 'self'",
    // Images stay open to HTTPS: the email design preview (a srcdoc frame
    // under this policy) shows organiser-chosen image URLs, and profile photos
    // may come from Google or Gravatar.
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https:",
    // The browser code only talks to this origin (no direct storage uploads,
    // analytics or third-party APIs), so scripts can't send data elsewhere.
    "connect-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDevelopment ? " 'unsafe-eval'" : ""}`,
    // Inline styles stay allowed: React `style` attributes are everywhere;
    // Radix dialogs lock scrolling with <style> tags that react-remove-scroll
    // adds at run time without a nonce; organiser email designs are previewed
    // in srcdoc frames, which inherit this policy, with their own <style>
    // blocks; and printed ID cards write a <style> into the print window.
    // A nonce here would make browsers ignore 'unsafe-inline' and block all
    // of those. Scripts remain protected by a per-request nonce and
    // strict-dynamic.
    "style-src 'self' 'unsafe-inline'",
    ...(process.env.NODE_ENV === "production" ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("Content-Security-Policy", csp);
  requestHeaders.set("x-nonce", nonce);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  // Bearer-capability pages (ticket, team management and join links, solo
  // submission links, attendance confirmation links, crew sign-up links,
  // invitations, password reset and email verification; docs/TEAMS.md,
  // docs/HACKATHON.md), signed-in areas and any signed-in request must never
  // be stored by a browser or shared cache. This header replaces Next's own
  // `private, no-store` in production, so say it here.
  // Every other page carries this request's CSP nonce, so no shared cache may
  // keep it (a stored copy would hand one nonce to every visitor): `private,
  // no-cache` makes the browser revalidate and keeps its back-forward cache,
  // which `no-store` would turn off. Pages also get `no-transform`:
  // Cloudflare Email Address Obfuscation injects an unsigned decoder script
  // after this CSP has been generated, and the per-request nonce policy
  // blocks it, so intermediaries must not transform application HTML. Public
  // files, generated share images and the `/.well-known/` files keep the
  // caching Next and their route give them, except the service worker, which
  // must never be cached after a deployment.
  if (pathname === "/sw.js") {
    response.headers.set("Cache-Control", "no-cache, no-store, must-revalidate, no-transform");
  } else if (isNoStorePage(pathname) || hasSessionCookie(request)) {
    response.headers.set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate, no-transform");
  } else if (!isPublicFile(pathname) && !isMetadataImage(pathname) && !isWellKnownFile(pathname)) {
    response.headers.set("Cache-Control", "private, no-cache, no-transform");
  }
  if (!isEmbedPage) {
    response.headers.set("X-Frame-Options", "DENY");
    // Pages keep other sites' windows out of their browsing context group and
    // can't be loaded as a cross-site resource. Public files (brand images in
    // emails) and share images stay loadable from anywhere.
    response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
    if (!isPublicFile(pathname) && !isMetadataImage(pathname)) response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  }
  return response;
}

export const config = {
  matcher: [
    "/api/:path*",
    "/search",
    // Server Actions post to any URL and are identified by this header, so
    // their origin check and ceiling must not depend on the path.
    { source: "/:path*", has: [{ type: "header", key: "next-action" }] },
    // Every other request except real static assets. The exclusions are
    // anchored to a path boundary: unanchored, `api` and `favicon.ico` also
    // matched organisation slugs such as `apidays` or `favicon-icons`. There
    // is no exception for prefetch headers: a client chooses its own headers,
    // and a request that skips the proxy is answered without the CSP, frame
    // and cache headers and without the limits above.
    "/((?!api/|_next/static/|_next/image/|_next/image$|favicon\\.ico$).*)",
  ],
};
