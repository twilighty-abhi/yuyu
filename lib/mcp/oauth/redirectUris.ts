/*
 * Redirect URI rules for MCP OAuth clients (docs/MCP.md, "Redirect URIs").
 * Pure, so the registration route, the consent page and the tests share it.
 *
 * At registration (RFC 7591) every URI must be one of:
 * - https, with a host, no user name or password and no fragment;
 * - http on a loopback address only (127.0.0.1, [::1] or localhost), for
 *   assistants running on the person's own computer (RFC 8252 section 7.3);
 * - a private-use scheme for a native app (RFC 8252 section 7.1) in the
 *   reverse-domain form the RFC asks for (`com.example.app:/callback`: at
 *   least two dot-separated labels), or the exact callback of a named MCP
 *   client that uses a single-word scheme (KNOWN_APP_REDIRECTS: Cursor's
 *   `cursor://anysphere.cursor-mcp/oauth/callback`).
 *   Schemes that belong to the operating system or the browser are refused
 *   even in reverse-domain form (OS_HANDLER_SCHEME_PREFIXES).
 *
 * The scheme rule is an allow-list, so a scheme nobody thought of (a script
 * or document scheme, an OS settings handler) is refused by default. It is
 * checked again at authorization time, so a client registered under the
 * older, looser rule is never redirected to a URI this rule refuses.
 *
 * At authorization and token time the presented URI must equal a
 * registered one character for character. The one exception, required by
 * RFC 8252 section 7.3, is the port of a loopback http URI: native apps pick
 * a free port each time they listen.
 */

/**
 * At most this many distinct redirect URIs per registration. VS Code 1.101
 * to 1.104 sent six (two vscode.dev callbacks and four loopback forms); the
 * length caps below bound what a registration can store.
 */
export const MAX_REDIRECT_URIS = 10;
/** The longest redirect URI presented at authorization or token time. */
export const MAX_REDIRECT_URI_LENGTH = 2000;
/** The longest redirect URI a new registration may hold (real callbacks are well under 200 characters). */
export const MAX_REGISTERED_REDIRECT_URI_LENGTH = 512;
/** All of one registration's redirect URIs together, in characters. */
export const MAX_REGISTERED_REDIRECT_URIS_TOTAL_LENGTH = 1024;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * Single-word private-use schemes of MCP clients in common use, accepted
 * although RFC 8252 asks for reverse-domain names, but only for the exact
 * callback that client registers: its authority, and a path that is the
 * given path or below it. A scheme alone would also reach every other URI
 * handler of the same application (an editor's extensions, for one), which
 * the consent page cannot tell apart. Add an entry only for a real client's
 * confirmed callback.
 */
export const KNOWN_APP_REDIRECTS: Readonly<Record<string, { authority: string; path: string }>> = {
  // Cursor's MCP OAuth callback (Cursor's forum and providers' MCP client
  // lists, 2026). Newer Cursor releases also use a loopback port.
  cursor: { authority: "anysphere.cursor-mcp", path: "/oauth/callback" },
};

/**
 * Reverse-domain schemes that open the operating system or the browser
 * rather than an assistant (macOS settings panes, Apple and Android system
 * apps, browser internals). Refused even though they have the right shape.
 */
const OS_HANDLER_SCHEME_PREFIXES = ["x-apple.", "com.apple.", "apple.", "android.", "com.android.", "com.google.android.", "ms-", "microsoft.", "windows.", "chrome.", "moz.", "firefox.", "edge.", "opera.", "safari."];

/** RFC 8252 section 7.1: a reverse domain name, at least two labels. */
const REVERSE_DOMAIN_SCHEME = /^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/;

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
  if (!isAllowedAppRedirect(scheme, url)) {
    return { ok: false, reason: "Use https, http on a loopback address, or a private-use scheme in reverse-domain form (such as com.example.app:/callback)." };
  }
  return { ok: true };
}

function isAllowedAppRedirect(scheme: string, url: URL) {
  const known = Object.hasOwn(KNOWN_APP_REDIRECTS, scheme) ? KNOWN_APP_REDIRECTS[scheme] : undefined;
  if (known) {
    return url.host === known.authority
      && (url.pathname === known.path || url.pathname.startsWith(`${known.path}/`));
  }
  if (!REVERSE_DOMAIN_SCHEME.test(scheme)) return false;
  return !OS_HANDLER_SCHEME_PREFIXES.some((prefix) => scheme.startsWith(prefix));
}

/**
 * The stricter checks for a new registration (after duplicates are
 * removed): at most MAX_REDIRECT_URIS, each passes
 * `checkRedirectUri` and is at most MAX_REGISTERED_REDIRECT_URI_LENGTH
 * characters, and all of them together at most
 * MAX_REGISTERED_REDIRECT_URIS_TOTAL_LENGTH.
 */
export function checkRegisteredRedirectUris(values: readonly string[]): RedirectUriCheck {
  if (values.length === 0 || values.length > MAX_REDIRECT_URIS) return { ok: false, reason: `Send between 1 and ${MAX_REDIRECT_URIS} different redirect URIs.` };
  let total = 0;
  for (const value of values) {
    const check = checkRedirectUri(value);
    if (!check.ok) return check;
    if (value.length > MAX_REGISTERED_REDIRECT_URI_LENGTH) return { ok: false, reason: `A redirect URI may have at most ${MAX_REGISTERED_REDIRECT_URI_LENGTH} characters.` };
    total += value.length;
  }
  if (total > MAX_REGISTERED_REDIRECT_URIS_TOTAL_LENGTH) return { ok: false, reason: `The redirect URIs may have at most ${MAX_REGISTERED_REDIRECT_URIS_TOTAL_LENGTH} characters together.` };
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
 * registration is open, so anyone can register a client with their own
 * address and even complete a consent with their own account; the page must
 * not bounce somebody else to that address (an open redirector, RFC 9700
 * section 4.11.2):
 * - signed out: sign in first, never redirect;
 * - signed in, and this member has a working grant for the client (they
 *   connected it themselves and it is still connected): redirect;
 * - signed in otherwise: show the error on Yuyu's page with a link the
 *   member chooses to follow.
 */
export type AuthorizationErrorDisposition = "sign-in" | "redirect" | "show";

export function authorizationErrorDisposition(input: { signedIn: boolean; memberHasGrant: boolean }): AuthorizationErrorDisposition {
  if (!input.signedIn) return "sign-in";
  return input.memberHasGrant ? "redirect" : "show";
}
