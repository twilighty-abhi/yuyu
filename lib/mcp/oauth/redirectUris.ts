/*
 * Redirect URI rules for MCP OAuth clients (docs/MCP.md, "Redirect URIs").
 * Pure, so the registration route, the consent page and the tests share it.
 *
 * At registration (RFC 7591) every URI must be one of:
 * - https, with a host, no user name or password and no fragment;
 * - http on a loopback address only (127.0.0.1, [::1] or localhost), for
 *   assistants running on the person's own computer (RFC 8252 section 7.3);
 * - a private-use scheme for a native app (RFC 8252 section 7.1), such as
 *   `cursor://…` or `com.example.app:/callback`, except schemes a browser
 *   would run or open as a document (`javascript:`, `data:`, `file:` and
 *   the others in BLOCKED_SCHEMES).
 *
 * At authorization and token time the presented URI must equal a
 * registered one character for character. The one exception, required by
 * RFC 8252 section 7.3, is the port of a loopback http URI: native apps pick
 * a free port each time they listen.
 */

export const MAX_REDIRECT_URIS = 10;
export const MAX_REDIRECT_URI_LENGTH = 2000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** Schemes that are never a redirect target: they run script, open documents or reach other protocols. */
const BLOCKED_SCHEMES = new Set([
  "javascript", "vbscript", "data", "blob", "file", "filesystem", "about", "view-source", "jar",
  "ws", "wss", "ftp", "sftp", "mailto", "tel", "sms", "intent", "chrome", "chrome-extension",
  "moz-extension", "ms-browser-extension", "resource", "urn", "content",
]);

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/;

export type RedirectUriCheck = { ok: true } | { ok: false; reason: string };

function parse(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Whether a URI may be registered as a redirect URI. */
export function checkRedirectUri(value: unknown): RedirectUriCheck {
  if (typeof value !== "string" || value.length === 0) return { ok: false, reason: "A redirect URI must be a non-empty string." };
  if (value.length > MAX_REDIRECT_URI_LENGTH) return { ok: false, reason: "A redirect URI is too long." };
  if (/[\u0000- \u007f\\]/.test(value)) return { ok: false, reason: "A redirect URI must not contain spaces, control characters or backslashes." };
  if (value.includes("#")) return { ok: false, reason: "A redirect URI must not contain a fragment." };
  const url = parse(value);
  if (!url) return { ok: false, reason: "A redirect URI must be an absolute URI." };
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (url.username || url.password) return { ok: false, reason: "A redirect URI must not contain a user name or password." };
  if (scheme === "https") {
    if (!url.hostname) return { ok: false, reason: "An https redirect URI needs a host." };
    return { ok: true };
  }
  if (scheme === "http") {
    if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
      return { ok: false, reason: "An http redirect URI is allowed only on a loopback address (127.0.0.1, [::1] or localhost); use https." };
    }
    return { ok: true };
  }
  if (!SCHEME_PATTERN.test(scheme) || BLOCKED_SCHEMES.has(scheme)) {
    return { ok: false, reason: "This redirect URI scheme is not allowed." };
  }
  return { ok: true };
}

function isLoopbackHttp(url: URL) {
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

/**
 * Whether a presented redirect URI matches one registered URI: exactly,
 * or, for a loopback http URI, exactly apart from the port.
 */
export function redirectUriMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  const a = parse(registered);
  const b = parse(presented);
  if (!a || !b || !isLoopbackHttp(a) || !isLoopbackHttp(b)) return false;
  if (presented.includes("#") || b.username || b.password) return false;
  // Compare everything but the port, as written (no normalisation beyond the URL parser's).
  const withoutPort = (url: URL) => `${url.protocol}//${url.hostname.toLowerCase()}${url.pathname}${url.search}`;
  return withoutPort(a) === withoutPort(b);
}

/** The registered URI a presented one matches, or null. */
export function matchRegisteredRedirectUri(registered: readonly string[], presented: unknown): string | null {
  if (typeof presented !== "string" || presented.length === 0 || presented.length > MAX_REDIRECT_URI_LENGTH) return null;
  return registered.find((uri) => redirectUriMatches(uri, presented)) ?? null;
}

/**
 * What the consent screen shows as the destination: the host of an
 * http(s) URI, or the scheme of a native app's URI. Never the full URI.
 */
export function redirectDestinationLabel(value: string): string {
  const url = parse(value);
  if (!url) return "an unknown address";
  if (url.protocol === "https:" || url.protocol === "http:") return url.host;
  return `${url.protocol}// (an app on your device)`;
}

/**
 * The redirect URI with the authorization response added (RFC 6749 section
 * 4.1.2 and RFC 9207's `iss`), keeping any query the client registered.
 */
export function buildAuthorizationRedirect(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

/**
 * What the consent page does with a request error that RFC 6749 section
 * 4.1.2.1 would send back to the client's registered redirect URI. Dynamic
 * registration is open, so until a request comes from a signed-in member the
 * page must not bounce anyone to an address a stranger registered (an open
 * redirector, RFC 9700 section 4.11.2):
 * - signed out: sign in first, never redirect;
 * - signed in, and the client has completed a consent before: redirect;
 * - signed in, and the client never has: show the error on Yuyu's page with
 *   a link the member chooses to follow.
 */
export type AuthorizationErrorDisposition = "sign-in" | "redirect" | "show";

export function authorizationErrorDisposition(input: { signedIn: boolean; clientHasConsented: boolean }): AuthorizationErrorDisposition {
  if (!input.signedIn) return "sign-in";
  return input.clientHasConsented ? "redirect" : "show";
}
