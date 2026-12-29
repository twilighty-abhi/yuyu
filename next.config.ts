import type { NextConfig } from "next";
import createMDX from "@next/mdx";

const allowedActionOrigins = process.env.ALLOWED_ACTION_ORIGINS
  ?.split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
// Development only. Extra hosts come from NEXT_DEV_ALLOWED_ORIGINS, for
// example a LAN address, or `*.trycloudflare.com` while testing on a phone
// through a Cloudflare quick tunnel (without it, Next.js blocks the app's
// scripts on the tunnel host and the page only half works). Nothing beyond
// 127.0.0.1 is allowed unless it is listed there.
const allowedDevOrigins = Array.from(new Set([
  "127.0.0.1",
  ...(process.env.NEXT_DEV_ALLOWED_ORIGINS
    ?.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean) ?? []),
]));
const isProduction = process.env.NODE_ENV === "production";

const nextConfig: NextConfig = {
  /** Prisma must not be bundled by Turbopack or model delegates (e.g. `eventSeries`) can be missing at runtime. */
  serverExternalPackages: ["@prisma/client", "sharp"],
  output: "standalone",
  // The guide reads its MDX sources at runtime for the table of contents and
  // search (lib/help/content.ts), so they ship with the standalone server.
  outputFileTracingIncludes: {
    "/help/**": ["./content/help/**/*.mdx"],
    "/api/help/**": ["./content/help/**/*.mdx"],
    // The MCP server serves the agent email template guide as a resource (lib/mcp/resources.ts).
    "/api/mcp": ["./docs/agents/email-templates.md"],
  },
  poweredByHeader: false,
  allowedDevOrigins,
  // The app never uses next/image, so the `/_next/image` optimizer (a
  // server-side fetch-and-resize endpoint) is turned off and answers 404.
  images: { unoptimized: true },
  experimental: {
    // proxy.ts makes Next buffer each request body so the route can read it
    // again. Bodies above this are cut off, not refused: keep it above the
    // largest body any route accepts (the 6 MB Server Action limit below;
    // route handlers cap their own JSON far lower) and below Next's 10 MB
    // default, so one request cannot make the server hold more.
    proxyClientMaxBodySize: "7mb",
    serverActions: {
      // The default is same-origin only. Configure this explicitly when a
      // trusted CDN/reverse proxy terminates requests on another hostname.
      ...(allowedActionOrigins?.length ? { allowedOrigins: allowedActionOrigins } : {}),
      bodySizeLimit: "6mb",
    },
  },
  async headers() {
    return [
      {
        // A service worker controls its own update lifecycle. Never let a CDN
        // serve an old worker after a deployment with new application chunks.
        source: "/sw.js",
        headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }],
      },
      {
        source: "/:path*",
        headers: [
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=()" },
          ...(isProduction
            ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" }]
            : []),
        ],
      },
      // Frame protection that does not depend on proxy.ts running for a
      // request. proxy.ts also sends it, with the CSP's frame-ancestors; only
      // the public embed route may be framed (by ALLOWED_EMBED_ORIGINS).
      {
        source: "/:path((?!embed/).*)",
        headers: [{ key: "X-Frame-Options", value: "DENY" }],
      },
      // The ticket routes are bearer capabilities: the download, the status
      // read and the live stream all carry the ticket token in the path. The
      // catch-all policy above also replaces a `Referrer-Policy` that a route
      // handler sets itself, so it is overridden here for everything below
      // the token, and for certificates.
      {
        source: "/api/ticket/:token/:path*",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/api/feedback/certificate/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Personal calendar feeds (docs/FEATURES.md, "Calendar feeds"): the
      // public /cal/{token}.ics address and the route the proxy rewrites it to.
      {
        source: "/cal/:file",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/api/calendar/personal/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Ticket, team management and join links are bearer capabilities too
      // (docs/TEAMS.md); the pages also set a no-referrer meta tag, but the
      // header covers the request before the document is parsed.
      {
        source: "/ticket/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/team/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/:orgSlug/:eventSlug/team/:joinToken",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Personal feedback links (?t=<ticket token>) and e-mailed certificate
      // links (?c=<signed claim>) carry a capability in the query string.
      {
        source: "/:orgSlug/:eventSlug/feedback",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/:orgSlug/:eventSlug/feedback/certificate",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Door registration links (docs/FEATURES.md, "On-the-spot
      // registration") carry their key in the query string (?k=).
      {
        source: "/:orgSlug/:eventSlug/door",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Solo submission links (docs/HACKATHON.md) are bearer capabilities.
      {
        source: "/submit/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Crew sign-up links (docs/CREW.md) are bearer capabilities.
      {
        source: "/crew/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Sponsor portal links (docs/SPONSOR_PORTAL.md) are bearer capabilities.
      {
        source: "/sponsor/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Speaker portal links (docs/SPEAKER_PORTAL.md) are bearer capabilities.
      {
        source: "/speaker/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Sponsor booth links (docs/SPONSOR_PORTAL.md, "Leads") carry the booth code.
      {
        source: "/sponsor/booth/:code",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Attendance confirmation links ("Are you still coming?") carry their
      // token in the URL (docs/SECURITY.md).
      {
        source: "/attend/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Email preferences links (docs/EMAIL_PREFERENCES.md) carry their
      // unsubscribe token in the path.
      {
        source: "/email/preferences/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Follow confirmation links (docs/FOLLOWERS.md) carry their token in the path.
      {
        source: "/follow/confirm/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Guests' data request links (docs/ACCOUNT_DELETION.md#guests-without-an-account)
      // carry their token in the path.
      {
        source: "/my-data/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // "Now and next" display links (docs/FEATURES.md) carry their token in
      // the path, on the screen and on the JSON it polls.
      {
        source: "/display/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/api/display/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Call-for-speakers manage links (docs/SPEAKER_CALL.md) carry their
      // token in the path.
      {
        source: "/proposal/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Event-group pass and manage links (docs/EVENT_GROUPS.md) carry their
      // view or manage token in the path.
      {
        source: "/pass/:path*",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Wallet passes for an event-group pass (docs/WALLET_PASSES.md) carry
      // the view token in the path, like the pass page.
      {
        source: "/api/pass/:viewToken/:path*",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // The Notion OAuth callback (docs/INTEGRATIONS.md, "Notion") arrives
      // with the authorization code and state in the query string.
      {
        source: "/api/integrations/notion/callback",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // Invitation, password-reset and email-verification links carry their
      // token in the URL as well.
      {
        source: "/join/:kind/:token",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/reset-password",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/verify-email",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
    ];
  },
};

// The in-app guide (content/help) is the only MDX. Plugin names are strings so
// Turbopack can load them.
const withMDX = createMDX({
  options: { remarkPlugins: ["remark-gfm"] },
});

export default withMDX(nextConfig);
