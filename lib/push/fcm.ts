import "server-only";

import crypto from "node:crypto";
import { importPKCS8, SignJWT } from "jose";
import { classifyPushResponse, type WebPushOutcome } from "@/lib/push/send";
import { appPushData, appPushReason, type AppPushMessage, type AppPushTransport } from "@/lib/push/appTransport";

/*
 * Android app push through Firebase Cloud Messaging, HTTP v1
 * (docs/PUSH_NOTIFICATIONS.md, part 2). A super admin saves the Firebase
 * project's service account key file; the worker exchanges it for a
 * short-lived OAuth access token (JWT bearer grant, cached until a minute
 * before it expires) and sends one request per device to
 * `fcm.googleapis.com/v1/projects/<project>/messages:send`.
 *
 * Only the two fixed Google hosts below are called (never the `token_uri`
 * from the key file), with a timeout and no redirects. The registration
 * token goes only into the request body to Google; nothing here logs a
 * token, a key or a response body. Only FCM's short error code is kept for
 * `lastError`, from a fixed list.
 */

export const FCM_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
export const FCM_API = "https://fcm.googleapis.com/v1/projects";
export const FCM_TIMEOUT_MS = 10_000;
export const FCM_SERVICE_ACCOUNT_MAX_LENGTH = 20_000;
/** Google Cloud project ids: 6 to 30 lower-case letters, digits and hyphens, starting with a letter. */
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const CLIENT_EMAIL = /^[^\s@]{1,200}@[A-Za-z0-9.-]{1,200}$/;
/** FCM v1 error codes (google.firebase.fcm.v1.FcmError) kept in `lastError`. */
const FCM_ERROR_CODES = new Set(["UNSPECIFIED_ERROR", "INVALID_ARGUMENT", "UNREGISTERED", "SENDER_ID_MISMATCH", "QUOTA_EXCEEDED", "UNAVAILABLE", "INTERNAL", "THIRD_PARTY_AUTH_ERROR"]);

export type FcmIdentity = { projectId: string; clientEmail: string; privateKey: string };

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Checks a pasted service account key file and keeps what sending needs.
 * Error messages never repeat any part of the file.
 */
export function parseFcmServiceAccount(json: string): Result<FcmIdentity> {
  const raw = json.trim();
  if (!raw) return { ok: false, error: "Paste the service account key file (JSON)." };
  if (raw.length > FCM_SERVICE_ACCOUNT_MAX_LENGTH) return { ok: false, error: "The service account key file is too long." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "The service account key file isn't valid JSON." };
  }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const clientEmail = typeof record?.client_email === "string" ? record.client_email.trim() : "";
  const privateKey = typeof record?.private_key === "string" ? record.private_key : "";
  const projectId = typeof record?.project_id === "string" ? record.project_id.trim() : "";
  if (record?.type !== "service_account" || !clientEmail || !privateKey) {
    return { ok: false, error: "This isn't a service account key file. In the Firebase console, open Project settings → Service accounts and generate a new private key." };
  }
  if (!PROJECT_ID.test(projectId)) return { ok: false, error: "The key file has no valid project_id." };
  if (!CLIENT_EMAIL.test(clientEmail)) return { ok: false, error: "The service account address in the key file isn't valid." };
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({ key: privateKey, format: "pem" });
  } catch {
    return { ok: false, error: "The private key in the service account file could not be read." };
  }
  if (key.asymmetricKeyType !== "rsa") return { ok: false, error: "The service account key must be an RSA key." };
  return { ok: true, value: { projectId, clientEmail, privateKey: key.export({ type: "pkcs8", format: "pem" }).toString() } };
}

/** The stored JSON of the decrypted service account, checked before use. */
export function readFcmServiceAccountBundle(json: string): { clientEmail: string; privateKey: string } | null {
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    if (typeof value.clientEmail !== "string" || typeof value.privateKey !== "string") return null;
    return { clientEmail: value.clientEmail, privateKey: value.privateKey };
  } catch {
    return null;
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

type CachedToken = { value: string; expiresAt: number } | { failure: "retry" | "rejected"; expiresAt: number };
/** A failed token request is remembered this long, so an outage or a refused account costs one request a minute, not one per message. */
const TOKEN_FAILURE_MS = 60_000;

/** Shared across Next.js bundles (AGENTS.md: in-process singletons live on globalThis). */
function tokenCache(): Map<string, CachedToken> {
  const store = globalThis as typeof globalThis & { [key: symbol]: Map<string, CachedToken> | undefined };
  const key = Symbol.for("yuyu.pushFcmTokens");
  store[key] ??= new Map();
  return store[key]!;
}

/** Test hook: forget cached access tokens. */
export function clearFcmTokenCache() {
  tokenCache().clear();
  pendingTokens().clear();
}

function cacheKey(identity: FcmIdentity) {
  // A replaced key gets a new entry: the digest covers the key itself.
  return crypto.createHash("sha256").update(`${identity.projectId}\u0000${identity.clientEmail}\u0000${identity.privateKey}`).digest("hex");
}

class FcmTokenError extends Error {
  override name = "FcmTokenError";
  constructor(readonly outcome: "retry" | "rejected") {
    super(outcome === "retry" ? "Firebase is unavailable right now." : "Firebase refused the service account.");
  }
}

async function requestAccessToken(identity: FcmIdentity, fetchImpl: FetchLike, now: number): Promise<{ value: string; expiresAt: number }> {
  const key = await importPKCS8(identity.privateKey, "RS256");
  const issuedAt = Math.floor(now / 1000);
  const assertion = await new SignJWT({ scope: FCM_SCOPE })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(identity.clientEmail)
    .setAudience(FCM_TOKEN_URL)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 3600)
    .sign(key);
  let response: Response;
  try {
    response = await fetchImpl(FCM_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(FCM_TIMEOUT_MS),
    });
  } catch {
    throw new FcmTokenError("retry");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new FcmTokenError(response.status === 408 || response.status === 429 || response.status >= 500 ? "retry" : "rejected");
  }
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof body?.access_token !== "string" || !body.access_token) throw new FcmTokenError("retry");
  const lifetime = typeof body.expires_in === "number" && body.expires_in > 0 ? Math.min(body.expires_in, 3600) : 3600;
  return { value: body.access_token, expiresAt: now + lifetime * 1000 };
}

/** Token requests in progress, so concurrent sends with a cold cache share one request. */
function pendingTokens(): Map<string, Promise<string>> {
  const store = globalThis as typeof globalThis & { [key: symbol]: Map<string, Promise<string>> | undefined };
  const key = Symbol.for("yuyu.pushFcmTokenRequests");
  store[key] ??= new Map();
  return store[key]!;
}

/**
 * A cached access token for the service account, refreshed a minute before
 * it expires. Concurrent callers share a request already in progress.
 */
export async function fcmAccessToken(identity: FcmIdentity, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<string> {
  const key = cacheKey(identity);
  const cached = tokenCache().get(key);
  if (cached && "failure" in cached && cached.expiresAt > now) throw new FcmTokenError(cached.failure);
  if (cached && "value" in cached && cached.expiresAt - 60_000 > now) return cached.value;
  const inFlight = pendingTokens().get(key);
  if (inFlight) return inFlight;
  const request = (async () => {
    try {
      const token = await requestAccessToken(identity, fetchImpl, now);
      tokenCache().set(key, token);
      return token.value;
    } catch (error) {
      const failure = error instanceof FcmTokenError ? error.outcome : "rejected";
      tokenCache().set(key, { failure, expiresAt: now + TOKEN_FAILURE_MS });
      throw new FcmTokenError(failure);
    } finally {
      pendingTokens().delete(key);
    }
  })();
  pendingTokens().set(key, request);
  return request;
}

/** The FCM v1 request body for one device. */
export function fcmRequestBody(message: AppPushMessage) {
  return {
    message: {
      token: message.token,
      notification: { title: message.title, body: message.body },
      data: appPushData(message),
      android: {
        priority: message.urgency === "high" ? "HIGH" : "NORMAL",
        ttl: `${Math.max(0, Math.floor(message.ttlSeconds))}s`,
        notification: { tag: message.tag },
      },
    },
  };
}

/** The FcmError code of an error response, from the fixed list only. */
export function fcmErrorCode(body: unknown): string | null {
  const details = (body as { error?: { details?: unknown } } | null)?.error?.details;
  if (!Array.isArray(details)) return null;
  for (const detail of details) {
    const code = (detail as { errorCode?: unknown } | null)?.errorCode;
    if (typeof code === "string" && FCM_ERROR_CODES.has(code)) return code;
  }
  return null;
}

/**
 * What an FCM answer means. `UNREGISTERED` (404) deletes the device. A
 * refusal of our credentials (401, 403, `THIRD_PARTY_AUTH_ERROR`) fails the
 * message as the channel's fault, so a misconfigured account never deletes
 * every Android device. `SENDER_ID_MISMATCH` fails the message against the
 * device, like `INVALID_ARGUMENT`: saving a different project already
 * deletes every Android device, so it means one phone sent a token from
 * another Firebase project (a debug build, say), and five in a row delete
 * it. 429 and 5xx retry.
 */
export function classifyFcmResponse(status: number, code: string | null, retryAfter: string | null = null): WebPushOutcome {
  const reason = appPushReason(status, code);
  if (status === 404 || code === "UNREGISTERED") return { result: "gone", status };
  if (code === "SENDER_ID_MISMATCH") return { result: "failed", reason };
  if (status === 401 || status === 403 || code === "THIRD_PARTY_AUTH_ERROR") return { result: "failed", reason, channelFault: true };
  const outcome = classifyPushResponse(status, retryAfter);
  if (outcome.result === "retry") return { ...outcome, reason };
  if (outcome.result === "failed") return { result: "failed", reason };
  return outcome;
}

async function readErrorBody(response: Response): Promise<unknown> {
  // Error bodies are small JSON; read at most 8 KB, parse it, keep only the code.
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < 8192) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/** One FCM transport for one worker pass. Never throws from `send`. */
export function createFcmTransport(identity: FcmIdentity, options: { fetchImpl?: FetchLike } = {}): AppPushTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async send(message) {
      let accessToken: string;
      try {
        accessToken = await fcmAccessToken(identity, fetchImpl);
      } catch (error) {
        return error instanceof FcmTokenError && error.outcome === "retry"
          ? { result: "retry", reason: "Firebase sign-in unavailable", channelFault: true }
          : { result: "failed", reason: "Firebase refused the service account", channelFault: true };
      }
      let response: Response;
      try {
        response = await fetchImpl(`${FCM_API}/${encodeURIComponent(identity.projectId)}/messages:send`, {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(fcmRequestBody(message)),
          redirect: "error",
          signal: AbortSignal.timeout(FCM_TIMEOUT_MS),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        return { result: "retry", reason: name === "TimeoutError" || name === "AbortError" ? "Timed out" : "Network error" };
      }
      if (response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { result: "sent" };
      }
      const code = fcmErrorCode(await readErrorBody(response));
      // An access token Google no longer accepts: forget it so the next message asks for a new one.
      if (response.status === 401) {
        tokenCache().delete(cacheKey(identity));
        return { result: "retry", reason: appPushReason(401, code), channelFault: true };
      }
      return classifyFcmResponse(response.status, code, response.headers.get("retry-after"));
    },
    close() {},
  };
}
