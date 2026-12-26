import "server-only";

import crypto from "node:crypto";
import { z } from "@/lib/zod";
import { IntegrationProviderError } from "@/lib/integrations/adapter";
import type { IntegrationCredentials } from "@/lib/integrations/credentials";
import type { GoogleSheetsConfig } from "@/lib/integrations/google/config";
import {
  GOOGLE_AUTHORIZE_URL,
  GOOGLE_DRIVE_ABOUT_URL,
  GOOGLE_DRIVE_FILE_SCOPE,
  GOOGLE_REVOKE_URL,
  GOOGLE_TOKEN_URL,
  googleFetch,
  readGoogleError,
  retryAfterMs,
} from "@/lib/integrations/google/http";

/*
 * Google OAuth for Sheets sync (docs/INTEGRATIONS.md, "Google Sheets"):
 * authorisation code flow with PKCE, the `drive.file` scope only, offline
 * access for a refresh token, and no `include_granted_scopes`, so a grant
 * made for Google sign-in through the same client is never merged into it.
 * Tokens are handed to saveIntegrationConnection, which encrypts them; they
 * are never logged, audited or put in an error.
 */

/** Refresh this long before Google's stated expiry. */
const REFRESH_MARGIN_MS = 2 * 60_000;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1).max(8192),
  expires_in: z.number().int().positive().max(86_400 * 7).optional(),
  refresh_token: z.string().min(1).max(8192).optional(),
  scope: z.string().max(4000).optional(),
  token_type: z.string().max(40).optional(),
});

/** A PKCE verifier (43 base64url characters, 256 bits) and its S256 challenge. */
export function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Google's consent screen for the drive.file scope. */
export function googleAuthorizeUrl(config: Pick<GoogleSheetsConfig, "clientId" | "redirectUri">, state: string, codeChallenge: string) {
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_DRIVE_FILE_SCOPE);
  // A refresh token, so the worker keeps syncing after the hour-long access token expires.
  url.searchParams.set("access_type", "offline");
  // Google returns a refresh token on every consent, including a reconnect.
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

function expiresAtFrom(expiresIn: number | undefined, now: number) {
  return new Date(now + (expiresIn ?? 3600) * 1000).toISOString();
}

export type GoogleCodeExchange = { credentials: IntegrationCredentials; scopes: string[] };

export class GoogleConnectError extends Error {
  override name = "GoogleConnectError";
  constructor(readonly reason: "exchange_failed" | "scope_missing" | "no_refresh_token") {
    super(reason);
  }
}

/** Exchange the authorisation code (with the PKCE verifier) for tokens. */
export async function exchangeGoogleCode(config: GoogleSheetsConfig, code: string, verifier: string, signal: AbortSignal, now = Date.now()): Promise<GoogleCodeExchange> {
  let response: Response;
  try {
    response = await googleFetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
      }).toString(),
      signal,
    });
  } catch {
    throw new GoogleConnectError("exchange_failed");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new GoogleConnectError("exchange_failed");
  }
  const parsed = tokenResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new GoogleConnectError("exchange_failed");
  const scopes = (parsed.data.scope ?? "").split(/\s+/).filter(Boolean);
  // Google's granular consent lets the person untick the Drive permission.
  if (!scopes.includes(GOOGLE_DRIVE_FILE_SCOPE)) throw new GoogleConnectError("scope_missing");
  if (!parsed.data.refresh_token) throw new GoogleConnectError("no_refresh_token");
  return {
    credentials: { accessToken: parsed.data.access_token, refreshToken: parsed.data.refresh_token, expiresAt: expiresAtFrom(parsed.data.expires_in, now) },
    scopes: [GOOGLE_DRIVE_FILE_SCOPE],
  };
}

/** Whether the access token has expired or will within two minutes. */
export function googleNeedsRefresh(credentials: IntegrationCredentials, now: Date) {
  if (!credentials.refreshToken) return false;
  if (!credentials.expiresAt) return true;
  const expiresAt = Date.parse(credentials.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt - now.getTime() < REFRESH_MARGIN_MS;
}

/** A new access token from the refresh token. A refused grant is an `auth` error (connect again). */
export async function refreshGoogleCredentials(config: GoogleSheetsConfig, credentials: IntegrationCredentials, signal: AbortSignal, now = Date.now()): Promise<IntegrationCredentials> {
  if (!credentials.refreshToken) throw new IntegrationProviderError("auth", "Google access expired; connect the account again");
  const response = await googleFetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credentials.refreshToken,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }).toString(),
    signal,
  });
  if (!response.ok) {
    const info = await readGoogleError(response);
    // The person revoked access, changed their password or the grant expired.
    if (info.code === "invalid_grant") throw new IntegrationProviderError("auth", "Google access was revoked or has expired; connect the account again");
    if (info.status === 429) throw new IntegrationProviderError("rate_limited", "Google asked Yuyu to slow down; the sync continues shortly", retryAfterMs(response));
    // invalid_client and the like: the instance's client, not this organisation's grant.
    if (info.status === 400 || info.status === 401) throw new IntegrationProviderError("transient", "Google refused this server's Google client; ask the server's administrator");
    throw new IntegrationProviderError("transient", "Google could not renew access right now; Yuyu will try again");
  }
  const parsed = tokenResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new IntegrationProviderError("transient", "Google sent an unexpected answer; Yuyu will try again");
  return {
    accessToken: parsed.data.access_token,
    // Google rarely rotates refresh tokens; keep the stored one unless a new one came.
    refreshToken: parsed.data.refresh_token ?? credentials.refreshToken,
    expiresAt: expiresAtFrom(parsed.data.expires_in, now),
    ...(credentials.extra ? { extra: credentials.extra } : {}),
  };
}

/**
 * Revoke the grant (Disconnect). Revoking the refresh token ends every token
 * of the grant. A token Google no longer knows is already revoked.
 */
export async function revokeGoogleGrant(credentials: IntegrationCredentials, signal: AbortSignal): Promise<void> {
  const response = await googleFetch(GOOGLE_REVOKE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: credentials.refreshToken ?? credentials.accessToken }).toString(),
    signal,
  });
  if (response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  const info = await readGoogleError(response);
  if (info.status === 400 && info.code === "invalid_token") return;
  throw new IntegrationProviderError("transient", "Google did not confirm the revocation");
}

/**
 * The connected account's address for the settings screen, from the Drive
 * "about" resource (allowed with drive.file). Best effort: without the Drive
 * API enabled on the project, the label is "Google account".
 */
export async function googleAccountLabel(accessToken: string, signal: AbortSignal): Promise<string> {
  try {
    const url = new URL(GOOGLE_DRIVE_ABOUT_URL);
    url.searchParams.set("fields", "user(emailAddress,displayName)");
    const response = await googleFetch(url.toString(), { method: "GET", headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" }, signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return "Google account";
    }
    const body = (await response.json().catch(() => null)) as { user?: { emailAddress?: unknown; displayName?: unknown } } | null;
    const email = typeof body?.user?.emailAddress === "string" ? body.user.emailAddress.trim() : "";
    if (email && email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email)) return email;
    const name = typeof body?.user?.displayName === "string" ? body.user.displayName.trim().slice(0, 120) : "";
    return name || "Google account";
  } catch {
    return "Google account";
  }
}
