/*
 * The Auth.js session cookie name, in one place for code that must recognise
 * the cookie without loading Auth.js (proxy.ts, lib/rateLimitIdentity.ts).
 * Auth.js uses the full cookie name, prefix included, as the JWT salt, and
 * splits a large token into chunks named `<name>.0`, `<name>.1`, ...
 */

/** The configured name (`cookies.sessionToken.name` in lib/auth.ts). */
export const SESSION_COOKIE_NAME = "yuyu.session-token.v2";

/** Cookie name prefixes a browser may store the session under. */
const SESSION_COOKIE_PREFIXES = ["__Host-", "__Secure-"] as const;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A session cookie name, optionally prefixed and chunked. Group 1 is the
 * unchunked name (the JWT salt), group 2 the chunk index.
 */
export const SESSION_COOKIE_PATTERN = new RegExp(
  `^((?:${SESSION_COOKIE_PREFIXES.map(escapeRegExp).join("|")})?${escapeRegExp(SESSION_COOKIE_NAME)})(?:\\.(\\d+))?$`,
);
