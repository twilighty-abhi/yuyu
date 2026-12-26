import "server-only";

import crypto from "node:crypto";
import http2 from "node:http2";
import type tls from "node:tls";
import { importPKCS8, SignJWT } from "jose";
import type { WebPushOutcome } from "@/lib/push/send";
import { appPushData, appPushReason, type AppPushMessage, type AppPushTransport } from "@/lib/push/appTransport";

/*
 * iOS app push through the Apple Push Notification service with token
 * authentication (docs/PUSH_NOTIFICATIONS.md, part 2). A super admin saves
 * the team id, the signing key's id, the app's bundle id and the .p8 key;
 * the worker signs an ES256 provider token (cached for 50 minutes: Apple
 * refuses tokens older than an hour and asks providers not to make a new one
 * more often than every 20 minutes) and sends over one HTTP/2 connection per
 * worker pass to `api.push.apple.com` (or Apple's development service for
 * apps built from Xcode).
 *
 * The device token goes only into the request path to Apple. Nothing here
 * logs a token, the key or a response; only Apple's short `reason` code is
 * kept for `lastError`, when it has the expected shape.
 */

export const APNS_PRODUCTION_ORIGIN = "https://api.push.apple.com";
export const APNS_SANDBOX_ORIGIN = "https://api.sandbox.push.apple.com";
export const APNS_TIMEOUT_MS = 10_000;
export const APNS_KEY_MAX_LENGTH = 5_000;
/** Provider tokens are reused this long (Apple: refresh between 20 and 60 minutes). */
export const APNS_PROVIDER_TOKEN_MS = 50 * 60_000;
const TEAM_ID = /^[A-Z0-9]{10}$/;
const KEY_ID = /^[A-Z0-9]{10}$/;
/** A reverse-DNS bundle id such as org.example.events. */
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const REASON = /^[A-Za-z]{1,60}$/;

export type ApnsIdentity = { teamId: string; keyId: string; bundleId: string; privateKey: string; sandbox: boolean };

export type ApnsCredentialInput = { teamId: string; keyId: string; bundleId: string; privateKeyPem: string; sandbox: boolean };

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export function isApnsBundleId(value: string): boolean {
  return value.length <= 155 && BUNDLE_ID.test(value);
}

/** Checks the identifiers; the error messages never repeat any part of a key. */
export function parseApnsIdentifiers(input: { teamId: string; keyId: string; bundleId: string }): Result<{ teamId: string; keyId: string; bundleId: string }> {
  const teamId = input.teamId.trim().toUpperCase();
  const keyId = input.keyId.trim().toUpperCase();
  const bundleId = input.bundleId.trim();
  if (!TEAM_ID.test(teamId)) return { ok: false, error: "Enter the 10-character Team ID from your Apple developer account." };
  if (!KEY_ID.test(keyId)) return { ok: false, error: "Enter the 10-character Key ID of the APNs signing key." };
  if (!isApnsBundleId(bundleId)) return { ok: false, error: "Enter the app's bundle ID, such as org.example.events." };
  return { ok: true, value: { teamId, keyId, bundleId } };
}

/** Checks a pasted .p8 signing key: an unencrypted P-256 private key. Returns it as PKCS #8 PEM. */
export function parseApnsPrivateKey(pem: string): Result<string> {
  const raw = pem.trim();
  if (!raw) return { ok: false, error: "Paste the APNs signing key (the .p8 file's contents)." };
  if (raw.length > APNS_KEY_MAX_LENGTH) return { ok: false, error: "The signing key is too long." };
  if (!raw.includes("-----BEGIN PRIVATE KEY-----")) return { ok: false, error: "Paste the whole .p8 file, including the BEGIN and END PRIVATE KEY lines." };
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({ key: raw, format: "pem" });
  } catch {
    return { ok: false, error: "The signing key could not be read." };
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return { ok: false, error: "An APNs signing key is a P-256 key (.p8 file) from Certificates, Identifiers & Profiles → Keys." };
  return { ok: true, value: key.export({ type: "pkcs8", format: "pem" }).toString() };
}

type CachedProviderToken = { value: string; expiresAt: number };

/** Shared across Next.js bundles (AGENTS.md: in-process singletons live on globalThis). */
function providerTokenCache(): Map<string, CachedProviderToken> {
  const store = globalThis as typeof globalThis & { [key: symbol]: Map<string, CachedProviderToken> | undefined };
  const key = Symbol.for("yuyu.pushApnsProviderTokens");
  store[key] ??= new Map();
  return store[key]!;
}

/** Test hook: forget cached provider tokens. */
export function clearApnsProviderTokenCache() {
  providerTokenCache().clear();
}

function cacheKey(identity: ApnsIdentity) {
  return crypto.createHash("sha256").update(`${identity.teamId}\u0000${identity.keyId}\u0000${identity.privateKey}`).digest("hex");
}

/** The ES256 provider token, reused for 50 minutes. */
export async function apnsProviderToken(identity: ApnsIdentity, now = Date.now()): Promise<string> {
  const key = cacheKey(identity);
  const cached = providerTokenCache().get(key);
  if (cached && cached.expiresAt > now) return cached.value;
  const signingKey = await importPKCS8(identity.privateKey, "ES256");
  const value = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: identity.keyId })
    .setIssuer(identity.teamId)
    .setIssuedAt(Math.floor(now / 1000))
    .sign(signingKey);
  providerTokenCache().set(key, { value, expiresAt: now + APNS_PROVIDER_TOKEN_MS });
  return value;
}

/** The APNs JSON body for one notification. */
export function apnsRequestBody(message: AppPushMessage) {
  return {
    aps: { alert: { title: message.title, body: message.body }, sound: "default" },
    ...appPushData(message),
  };
}

/** Apple's `reason` from an error body, when it has the expected shape. */
export function apnsReason(body: string): string | null {
  try {
    const value = JSON.parse(body) as { reason?: unknown };
    return typeof value.reason === "string" && REASON.test(value.reason) ? value.reason : null;
  } catch {
    return null;
  }
}

/**
 * What an APNs answer means. 410 (`Unregistered`) deletes the device. A bad
 * or wrong-topic token (400 `BadDeviceToken`, `DeviceTokenNotForTopic`)
 * fails the message and counts toward the device, so it is deleted after
 * repeated failures; a wrong environment setting never wipes every iOS
 * device at once. A refused provider token (403) is the channel's fault;
 * an expired one is retried with a new token. 429 and 5xx retry.
 */
export function classifyApnsResponse(status: number, reason: string | null): WebPushOutcome {
  const text = appPushReason(status, reason);
  if (status === 200) return { result: "sent" };
  if (status === 410 || reason === "Unregistered") return { result: "gone", status };
  if (status === 403 && reason === "ExpiredProviderToken") return { result: "retry", reason: text, channelFault: true };
  if (status === 403) return { result: "failed", reason: text, channelFault: true };
  if (status === 429 || status >= 500) return { result: "retry", reason: text };
  if (reason === "TopicDisallowed" || reason === "BadTopic" || reason === "MissingTopic") return { result: "failed", reason: text, channelFault: true };
  return { result: "failed", reason: text };
}

export type ApnsTransportOptions = {
  /** Tests only: a local server, and how to trust it. */
  origin?: string;
  tls?: Pick<tls.ConnectionOptions, "ca" | "checkServerIdentity">;
  timeoutMs?: number;
};

/**
 * One APNs transport for one worker pass: a single HTTP/2 connection, opened
 * on the first message and closed by `close()`. Never throws from `send`.
 */
export function createApnsTransport(identity: ApnsIdentity, options: ApnsTransportOptions = {}): AppPushTransport {
  const origin = options.origin ?? (identity.sandbox ? APNS_SANDBOX_ORIGIN : APNS_PRODUCTION_ORIGIN);
  const timeoutMs = options.timeoutMs ?? APNS_TIMEOUT_MS;
  let session: http2.ClientHttp2Session | null = null;

  const connection = () => {
    if (session && !session.closed && !session.destroyed) return session;
    const opened = http2.connect(origin, { ...(options.tls ?? {}) });
    // Connection errors surface on each request; never crash the worker.
    opened.on("error", () => undefined);
    opened.setTimeout(timeoutMs * 3, () => opened.destroy());
    session = opened;
    return opened;
  };

  return {
    async send(message) {
      let providerToken: string;
      try {
        providerToken = await apnsProviderToken(identity);
      } catch {
        return { result: "failed", reason: "The APNs signing key could not be used", channelFault: true };
      }
      const body = JSON.stringify(apnsRequestBody(message));
      return new Promise<WebPushOutcome>((resolve) => {
        let settled = false;
        const done = (outcome: WebPushOutcome) => {
          if (settled) return;
          settled = true;
          // A provider token Apple calls expired: sign a new one for the retry.
          if (outcome.result === "retry" && outcome.reason.includes("ExpiredProviderToken")) providerTokenCache().delete(cacheKey(identity));
          resolve(outcome);
        };
        let request: http2.ClientHttp2Stream;
        try {
          request = connection().request({
            ":method": "POST",
            ":path": `/3/device/${message.token}`,
            authorization: `bearer ${providerToken}`,
            "apns-topic": identity.bundleId,
            "apns-push-type": "alert",
            "apns-priority": message.urgency === "high" ? "10" : "5",
            "apns-expiration": String(Math.floor(message.expiresAt.getTime() / 1000)),
            "content-type": "application/json",
          });
        } catch {
          done({ result: "retry", reason: "Network error" });
          return;
        }
        let status = 0;
        const chunks: Buffer[] = [];
        let size = 0;
        request.setTimeout(timeoutMs, () => {
          request.close(http2.constants.NGHTTP2_CANCEL);
          done({ result: "retry", reason: "Timed out" });
        });
        request.on("response", (headers) => {
          status = Number(headers[":status"] ?? 0);
        });
        request.on("data", (chunk: Buffer) => {
          if (size < 1024) chunks.push(chunk);
          size += chunk.length;
        });
        request.on("end", () => {
          const reason = status === 200 ? null : apnsReason(Buffer.concat(chunks).toString("utf8").slice(0, 1024));
          done(status ? classifyApnsResponse(status, reason) : { result: "retry", reason: "No answer" });
        });
        request.on("error", () => done({ result: "retry", reason: "Network error" }));
        request.on("close", () => done(status ? classifyApnsResponse(status, null) : { result: "retry", reason: "Network error" }));
        request.end(body);
      });
    },
    close() {
      const open = session;
      session = null;
      if (open && !open.closed && !open.destroyed) open.close();
    },
  };
}
