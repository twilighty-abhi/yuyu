/*
 * The Auth.js web session cookie name (lib/webSession.ts sets it in
 * lib/auth.ts). No server-only imports, so proxy.ts can use it too.
 */

export const LEGACY_SESSION_COOKIE = "yuyu.session-token.v2";

/** True when the deployment is served over HTTPS (production always is, lib/env.ts). */
export function isHttpsAuthUrl(authUrl = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL) {
  return Boolean(authUrl?.trim().toLowerCase().startsWith("https://"));
}

/**
 * `__Host-yuyu.session-token.v2` on HTTPS, the unprefixed name on plain-HTTP
 * development and CI servers. Only this name is a session: on HTTPS an
 * unprefixed cookie is a leftover from before the prefix (or planted by a
 * sibling host) and is ignored until it expires.
 */
export function sessionCookieName(authUrl = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL) {
  return isHttpsAuthUrl(authUrl) ? `__Host-${LEGACY_SESSION_COOKIE}` : LEGACY_SESSION_COOKIE;
}

/** Whether a cookie name is the session cookie or one of its chunks (`name.0`, `name.1`, ...). */
export function isSessionCookieName(name: string, authUrl?: string) {
  const configured = sessionCookieName(authUrl);
  return name === configured || (name.startsWith(`${configured}.`) && /^\d+$/.test(name.slice(configured.length + 1)));
}
