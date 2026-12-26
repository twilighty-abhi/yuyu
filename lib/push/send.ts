import "server-only";

import { isAllowedWebPushEndpoint } from "@/lib/push/endpoint";
import type { StoredWebPushSubscription } from "@/lib/push/secrets";
import { base64UrlDecode, encryptWebPushPayload, vapidAuthorizationHeader, type VapidKeys } from "@/lib/push/webPushCrypto";

/*
 * One web push request (RFC 8030). The endpoint is checked against the push
 * service list again (lib/push/endpoint.ts), redirects are not followed, and
 * the request times out. Nothing here logs the endpoint, its keys or the
 * response body.
 */

export const WEB_PUSH_TIMEOUT_MS = 10_000;

export type WebPushPayload = { title: string; body: string; url: string; tag: string };

export type WebPushOutcome =
  /** Accepted by the push service. */
  | { result: "sent" }
  /** The subscription is gone (unsubscribed or expired): delete it. */
  | { result: "gone"; status: number }
  /** Try again later (rate limited, the service is down, no answer). */
  | { result: "retry"; reason: string; retryAfterMs?: number; channelFault?: boolean }
  /**
   * This message can never be delivered (refused as too large or malformed).
   * `channelFault`: the push service refused our credentials or settings, not
   * the device, so the failure does not count toward deleting the device.
   */
  | { result: "failed"; reason: string; channelFault?: boolean };

export type WebPushRequest = {
  subscription: StoredWebPushSubscription;
  payload: WebPushPayload;
  ttlSeconds: number;
  urgency: "normal" | "high";
  sender: { keys: VapidKeys; subject: string };
};

export type WebPushTransport = (request: WebPushRequest) => Promise<WebPushOutcome>;

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 3600) * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.min(Math.max(at - Date.now(), 0), 3600_000) : undefined;
}

/** What a push service's status code means for the message and the subscription. */
export function classifyPushResponse(status: number, retryAfter: string | null = null): WebPushOutcome {
  if (status >= 200 && status < 300) return { result: "sent" };
  // 404/410: unsubscribed or expired. Only these delete the device.
  if (status === 404 || status === 410) return { result: "gone", status };
  // 401/403 is a problem on our side (the subject, the clock, the signing):
  // replacing the key pair already deletes every web subscription, so these
  // fail the message and count toward the device's failures instead of
  // wiping every device on the instance in one pass.
  if (status === 401 || status === 403) return { result: "failed", reason: `HTTP ${status}` };
  if (status === 429 || status >= 500) return { result: "retry", reason: `HTTP ${status}`, retryAfterMs: retryAfterMs(retryAfter) };
  return { result: "failed", reason: `HTTP ${status}` };
}

export const sendWebPush: WebPushTransport = async (request) => {
  if (!isAllowedWebPushEndpoint(request.subscription.endpoint)) return { result: "gone", status: 0 };
  let body: Buffer;
  try {
    body = encryptWebPushPayload({
      plaintext: Buffer.from(JSON.stringify(request.payload), "utf8"),
      userAgentPublicKey: base64UrlDecode(request.subscription.p256dh),
      authSecret: base64UrlDecode(request.subscription.auth),
    });
  } catch {
    // A stored key that no longer parses: the subscription is unusable.
    return { result: "gone", status: 0 };
  }
  try {
    const response = await fetch(request.subscription.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WEB_PUSH_TIMEOUT_MS),
      headers: {
        Authorization: vapidAuthorizationHeader({ endpoint: request.subscription.endpoint, subject: request.sender.subject, keys: request.sender.keys }),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(Math.max(0, Math.floor(request.ttlSeconds))),
        Urgency: request.urgency,
      },
      body: new Uint8Array(body),
    });
    // The body is never read: it can echo the endpoint.
    await response.body?.cancel().catch(() => undefined);
    return classifyPushResponse(response.status, response.headers.get("retry-after"));
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { result: "retry", reason: name === "TimeoutError" || name === "AbortError" ? "Timed out" : "Network error" };
  }
};
