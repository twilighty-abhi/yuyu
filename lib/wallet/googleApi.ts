import { importPKCS8, SignJWT } from "jose";
import type { GoogleWalletIdentity } from "@/lib/wallet/google";

/*
 * Google Wallet REST calls for live updates (docs/WALLET_PASSES.md, "Live
 * updates"): a service-account access token (OAuth 2.0 JWT bearer grant) and
 * PATCH requests for event ticket classes and objects. Only the two fixed
 * Google hosts below are called, with a timeout and no redirects. Response
 * bodies are never logged or stored; only the HTTP status is used.
 */

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_WALLET_API = "https://walletobjects.googleapis.com/walletobjects/v1";
export const GOOGLE_WALLET_SCOPE = "https://www.googleapis.com/auth/wallet_object.issuer";
const TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * - `ok`: Google applied the change.
 * - `missing`: no such class or object yet (nobody saved the pass): nothing to update.
 * - `retry`: Google or the network failed for now.
 * - `rejected`: Google refused the request (permissions, a bad value): an operator has to look.
 */
export type GooglePatchOutcome = "ok" | "missing" | "retry" | "rejected";

export function classifyGoogleStatus(status: number): GooglePatchOutcome {
  if (status >= 200 && status < 300) return "ok";
  if (status === 404) return "missing";
  if (status === 408 || status === 429 || status >= 500) return "retry";
  return "rejected";
}

type CachedToken = { value: string; expiresAt: number } | { failure: "retry" | "rejected"; expiresAt: number };
/** A failed token request is remembered this long, so an outage or a refused account costs one request, not one per pass. */
const TOKEN_FAILURE_MS = 60_000;

function tokenCache(): Map<string, CachedToken> {
  const store = globalThis as typeof globalThis & { [key: symbol]: Map<string, CachedToken> | undefined };
  const key = Symbol.for("yuyu.walletGoogleTokens");
  store[key] ??= new Map();
  return store[key]!;
}

/** Test hook: forget cached access tokens. */
export function clearGoogleTokenCache() {
  tokenCache().clear();
}

export class GoogleWalletApiError extends Error {
  override name = "GoogleWalletApiError";
  constructor(readonly outcome: Exclude<GooglePatchOutcome, "ok" | "missing">) {
    super(outcome === "retry" ? "Google Wallet is unavailable right now." : "Google Wallet refused the service account.");
  }
}

/** A cached access token for the service account, refreshed a minute before it expires. */
export async function googleAccessToken(identity: GoogleWalletIdentity, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<string> {
  const cacheKey = `${identity.clientEmail}\u0000${identity.issuerId}`;
  const cached = tokenCache().get(cacheKey);
  if (cached && "failure" in cached && cached.expiresAt > now) throw new GoogleWalletApiError(cached.failure);
  if (cached && "value" in cached && cached.expiresAt - 60_000 > now) return cached.value;
  try {
    return await requestAccessToken(identity, fetchImpl, now, cacheKey);
  } catch (error) {
    const failure = error instanceof GoogleWalletApiError ? error.outcome : "retry";
    tokenCache().set(cacheKey, { failure, expiresAt: now + TOKEN_FAILURE_MS });
    throw new GoogleWalletApiError(failure);
  }
}

async function requestAccessToken(identity: GoogleWalletIdentity, fetchImpl: FetchLike, now: number, cacheKey: string): Promise<string> {
  const key = await importPKCS8(identity.privateKey, "RS256");
  const issuedAt = Math.floor(now / 1000);
  const assertion = await new SignJWT({ scope: GOOGLE_WALLET_SCOPE })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(identity.clientEmail)
    .setAudience(GOOGLE_TOKEN_URL)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 3600)
    .sign(key);
  let response: Response;
  try {
    response = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new GoogleWalletApiError("retry");
  }
  if (!response.ok) throw new GoogleWalletApiError(classifyGoogleStatus(response.status) === "retry" ? "retry" : "rejected");
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof body?.access_token !== "string" || !body.access_token) throw new GoogleWalletApiError("retry");
  const lifetime = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600;
  tokenCache().set(cacheKey, { value: body.access_token, expiresAt: now + lifetime * 1000 });
  return body.access_token;
}

/** PATCH one event ticket class or object by id. Never throws. */
export async function patchGoogleWalletResource(input: {
  identity: GoogleWalletIdentity;
  resource: "eventTicketClass" | "eventTicketObject";
  id: string;
  body: Record<string, unknown>;
  fetchImpl?: FetchLike;
}): Promise<GooglePatchOutcome> {
  const fetchImpl = input.fetchImpl ?? fetch;
  let token: string;
  try {
    token = await googleAccessToken(input.identity, fetchImpl);
  } catch (error) {
    return error instanceof GoogleWalletApiError ? error.outcome : "retry";
  }
  try {
    const response = await fetchImpl(`${GOOGLE_WALLET_API}/${input.resource}/${encodeURIComponent(input.id)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(input.body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    // An access token Google no longer accepts: fetch a new one next time.
    if (response.status === 401) {
      tokenCache().delete(`${input.identity.clientEmail}\u0000${input.identity.issuerId}`);
      return "retry";
    }
    return classifyGoogleStatus(response.status);
  } catch {
    return "retry";
  }
}
