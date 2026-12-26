/*
 * Organisation slugs that may not be registered, because the organisation's
 * public pages live at `/{slug}` and `/{slug}/{eventSlug}`.
 *
 * A static route wins for its exact path, but its child paths fall through to
 * `app/[orgSlug]/[eventSlug]`. An organisation called `account` or
 * `reset-password` could therefore publish its own page at
 * `/account/{anything}` or `/reset-password/{anything}`, under a path
 * visitors associate with the application itself.
 *
 * The check applies when a slug is chosen (createOrganisation and
 * checkSlugAvailability in app/actions/org.ts). Organisations that already hold one of these slugs are
 * kept (docs/ROUTES.md): nothing here runs when their pages are resolved.
 */

/**
 * Every first-level folder under `app/` (route groups flattened, dynamic
 * segments left out). `tests/unit/reserved-slugs.test.ts` reads the folder
 * and fails when a new top-level route is missing here.
 */
export const APP_ROUTE_SEGMENTS = [
  "about",
  "account",
  "actions",
  "api",
  "attend",
  "confirm-email",
  "crew",
  "dashboard",
  "discover",
  "display",
  "email",
  "embed",
  "features",
  "follow",
  "help",
  "join",
  "keep-account",
  "login",
  "my-data",
  "oauth",
  "out",
  "pass",
  "privacy",
  "proposal",
  "reset-password",
  "search",
  "speaker",
  "sponsor",
  "styles",
  "submit",
  "super-admin",
  "super-admin-mfa",
  "team",
  "terms",
  "ticket",
  "verify-email",
] as const;

/** First-level folders under `public/`, served from the site root (same test). */
export const PUBLIC_FOLDER_SEGMENTS = ["brand", "help", "landing"] as const;

/**
 * Names kept free although no route uses them today: the earlier list, the
 * stems of the root metadata files (`/robots.txt`, `/sitemap.xml`,
 * `/manifest.webmanifest`, `/favicon.ico`, `/icon.svg`, `/apple-icon.png`,
 * `/sw.js`, `/.well-known`), the sign-in words a visitor would read as
 * part of the application, and `cal`: personal calendar feeds live at
 * `/cal/{token}.ics`, which the proxy rewrites without an `app/cal` folder so
 * an organisation that already holds the slug keeps its event pages.
 */
const OTHER_RESERVED = [
  "new",
  "org",
  "event",
  "series",
  "members",
  "settings",
  "static",
  "public",
  "assets",
  "favicon",
  "icon",
  "apple-icon",
  "robots",
  "sitemap",
  "manifest",
  "sw",
  "well-known",
  "admin",
  "auth",
  "signin",
  "signup",
  "signout",
  "logout",
  "register",
  "cal",
] as const;

export const RESERVED_ORGANISATION_SLUGS: ReadonlySet<string> = new Set<string>([
  ...APP_ROUTE_SEGMENTS,
  ...PUBLIC_FOLDER_SEGMENTS,
  ...OTHER_RESERVED,
]);

/**
 * Slug prefixes that are reserved as a whole. `api`: route handlers live
 * under `/api`, and proxies and matchers commonly select them by that prefix
 * without a `/` boundary, so `/apiary` or `/api-club` must not be tenant
 * pages. `favicon` likewise for `/favicon.ico`. (`_next` can never be a slug.)
 */
export const RESERVED_ORGANISATION_SLUG_PREFIXES = ["api", "favicon"] as const;

export function isReservedOrganisationSlug(slug: string): boolean {
  const normalised = slug.trim().toLowerCase();
  if (!normalised) return false;
  if (RESERVED_ORGANISATION_SLUGS.has(normalised)) return true;
  return RESERVED_ORGANISATION_SLUG_PREFIXES.some((prefix) => normalised.startsWith(prefix));
}
