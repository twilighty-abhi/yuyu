/*
 * App-link association files for the Yuyu mobile apps (Android and iOS).
 * Both are opt-in: without configuration they claim nothing.
 */

export const ANDROID_PACKAGE_NAME = "com.twilighty.yuyu";

function list(raw: string | undefined) {
  return (raw ?? "").split(",").map((value) => value.trim()).filter(Boolean);
}

/** Digital Asset Links statement from `ANDROID_APP_SHA256_CERT_FINGERPRINTS`. */
export function assetLinksStatement(rawFingerprints = process.env.ANDROID_APP_SHA256_CERT_FINGERPRINTS) {
  const fingerprints = list(rawFingerprints)
    .map((value) => value.toUpperCase())
    .filter((value) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value));
  if (fingerprints.length === 0) return [];
  return [{
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: ANDROID_PACKAGE_NAME, sha256_cert_fingerprints: fingerprints },
  }];
}

/*
 * Apple `components` patterns support only `*` (any characters, including
 * "/") and `?` (one character), evaluated in order with the first match
 * winning. The list is therefore an allow-list built from exclusions: the
 * iOS app opens exactly `/ticket/{token}`, `/{org}/{event}` and
 * `/{org}/{event}/feedback` (Router.handle in the iOS app), so the exclusions
 * below name every other first-level route and file folder, a pattern of
 * three wildcard segments leaves every deeper path to the browser once the
 * feedback form is claimed, and only then are two wildcard segments claimed
 * for event pages. Bearer-link pages
 * (`/pass/…`, `/sponsor/…`, `/speaker/…`, `/proposal/…`, `/my-data/…`,
 * `/display/…`, `/follow/…`, `/email/…`, `/cal/…`) must open in the browser,
 * which can use them; the app would treat them as an unknown event.
 * `tests/unit/mobile-app-links.test.ts` fails when a route under `app/` is
 * claimed without being listed as intended here.
 *
 * Event short codes are left out: `/???????` cannot require the uppercase
 * letter every short code has, so it would also claim 7-character
 * organisation pages. Short links still open the website, which redirects to
 * the event page (claimed below).
 */
export const APP_LINK_EXCLUDED_PATHS = [
  "/api/*",
  "/_next/*",
  "/.well-known/*",
  "/dashboard",
  "/dashboard/*",
  "/account",
  "/account/*",
  "/super-admin",
  "/super-admin/*",
  "/super-admin-mfa",
  "/super-admin-mfa/*",
  "/login",
  "/login/*",
  "/reset-password",
  "/reset-password/*",
  "/verify-email",
  "/verify-email/*",
  "/confirm-email/*",
  "/keep-account/*",
  "/join/*",
  "/embed/*",
  "/help",
  "/help/*",
  "/team/*",
  "/submit/*",
  "/attend/*",
  "/crew/*",
  "/pass/*",
  "/sponsor/*",
  "/speaker/*",
  "/proposal/*",
  "/my-data/*",
  "/display/*",
  "/follow/*",
  "/email/*",
  "/oauth/*",
  "/out/*",
  "/cal/*",
  "/brand/*",
  "/landing/*",
  "/*/calendar.ics",
  "/*/g/*",
  "/*/i/*",
  "/ticket/*/*",
] as const;

/**
 * Evaluated in order after the exclusions: attendee tickets, feedback forms,
 * then every deeper path left to the browser, then event pages.
 */
export const APP_LINK_ORDERED_COMPONENTS = [
  { path: "/ticket/*", comment: "Attendee tickets" },
  { path: "/*/*/*/*", exclude: true },
  { path: "/*/*/feedback", comment: "Event feedback forms" },
  { path: "/*/*/*", exclude: true },
  { path: "/*/*", comment: "Event pages" },
] as const satisfies ReadonlyArray<{ path: string; comment?: string; exclude?: true }>;

/**
 * Apple App Site Association from `APPLE_APP_IDS` ("TEAMID.bundle.id", comma
 * separated); empty details when unset.
 */
export function appleAppSiteAssociation(rawAppIds = process.env.APPLE_APP_IDS) {
  const appIDs = list(rawAppIds).filter((value) => /^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$/.test(value));
  if (appIDs.length === 0) return { applinks: { details: [] } };
  return {
    applinks: {
      details: [{
        appIDs,
        components: [
          ...APP_LINK_EXCLUDED_PATHS.map((path) => ({ "/": path, exclude: true })),
          ...APP_LINK_ORDERED_COMPONENTS.map((component) => ("exclude" in component ? { "/": component.path, exclude: true } : { "/": component.path, comment: component.comment })),
        ],
      }],
    },
  };
}
