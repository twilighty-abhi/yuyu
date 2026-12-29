import "server-only";

import crypto from "crypto";
import { decryptInstanceConfigSecret, encryptPrefixedInstanceValue } from "@/lib/instanceConfigSecrets";
import { isAllowedWebPushEndpoint, type WebPushSubscriptionInput } from "@/lib/push/endpoint";
import { normaliseAppPushToken, type AppPushPlatform } from "@/lib/push/appDevice";

/*
 * Push endpoints at rest (docs/PUSH_NOTIFICATIONS.md). A web push endpoint
 * with its keys is a bearer value: anyone holding it can send that browser
 * notifications that look like Yuyu's. Stored as AES-GCM ciphertext under
 * the domain-separated instance key, with a purpose prefix inside the
 * ciphertext so no other instance secret can be read back as one, and found
 * again by a SHA-256 digest. Decrypted only by the worker to send.
 */

const WEB_PURPOSE = "push-web-subscription:v1:";
const APP_PURPOSE = "push-app-token:v1:";

export function pushEndpointHash(endpointOrToken: string): string {
  return crypto.createHash("sha256").update(endpointOrToken, "utf8").digest("hex");
}

export function encryptWebPushSubscription(subscription: WebPushSubscriptionInput): string {
  const value = JSON.stringify({ endpoint: subscription.endpoint, p256dh: subscription.keys.p256dh, auth: subscription.keys.auth });
  return encryptPrefixedInstanceValue(`${WEB_PURPOSE}${value}`);
}

export type StoredWebPushSubscription = { endpoint: string; p256dh: string; auth: string };

/** The subscription, or null when it cannot be read (a changed key, another kind of secret, a host no longer allowed). */
export function decryptWebPushSubscription(encrypted: string): StoredWebPushSubscription | null {
  try {
    const value = decryptInstanceConfigSecret(encrypted);
    if (!value.startsWith(WEB_PURPOSE)) return null;
    const parsed = JSON.parse(value.slice(WEB_PURPOSE.length)) as Partial<StoredWebPushSubscription>;
    if (typeof parsed.endpoint !== "string" || typeof parsed.p256dh !== "string" || typeof parsed.auth !== "string") return null;
    if (!isAllowedWebPushEndpoint(parsed.endpoint)) return null;
    return { endpoint: parsed.endpoint, p256dh: parsed.p256dh, auth: parsed.auth };
  } catch {
    return null;
  }
}

/** An app's device token (FCM or APNs) at rest, bound to its platform inside the ciphertext. */
export function encryptAppPushToken(platform: AppPushPlatform, normalisedToken: string): string {
  return encryptPrefixedInstanceValue(`${APP_PURPOSE}${platform}:${normalisedToken}`);
}

/** The token, or null when it cannot be read or was stored for another platform. */
export function decryptAppPushToken(encrypted: string, platform: AppPushPlatform): string | null {
  try {
    const value = decryptInstanceConfigSecret(encrypted);
    const prefix = `${APP_PURPOSE}${platform}:`;
    if (!value.startsWith(prefix)) return null;
    return normaliseAppPushToken(platform, value.slice(prefix.length));
  } catch {
    return null;
  }
}
