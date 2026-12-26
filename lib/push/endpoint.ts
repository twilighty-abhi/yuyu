import { z } from "@/lib/zod";
import { base64UrlDecode, isP256PublicKey, WEB_PUSH_AUTH_BYTES } from "@/lib/push/webPushCrypto";

/*
 * Which web push endpoints Yuyu sends to (docs/PUSH_NOTIFICATIONS.md). A
 * browser hands its subscription to the page, and the page to the server, so
 * the endpoint URL is input like any other: without this list a caller could
 * make the push worker POST to any address, including the instance's own
 * network. Only the push services of the major browsers are accepted, over
 * HTTPS on the default port, checked when subscribing and again before
 * every send.
 */

/** Exact hosts. */
const PUSH_SERVICE_HOSTS = new Set([
  // Chrome, Edge on Android, Samsung Internet, Opera and other Chromium browsers.
  "fcm.googleapis.com",
  "android.googleapis.com",
  // Firefox.
  "updates.push.services.mozilla.com",
  // Safari (macOS 13+, iOS 16.4+ home screen apps).
  "web.push.apple.com",
]);

/** Hosts under these domains (Edge on Windows uses regional WNS hosts). */
const PUSH_SERVICE_SUFFIXES = [".notify.windows.com", ".push.apple.com"];

export const WEB_PUSH_ENDPOINT_MAX = 1024;

export function isAllowedWebPushEndpoint(value: string): boolean {
  if (value.length > WEB_PUSH_ENDPOINT_MAX) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password || url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (PUSH_SERVICE_HOSTS.has(host)) return true;
  return PUSH_SERVICE_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length && /^[a-z0-9.-]+$/.test(host));
}

const base64Url = (bytes: number) => z.string().trim().regex(/^[A-Za-z0-9_-]+$/).length(Math.ceil((bytes * 4) / 3));

/** `PushSubscription.toJSON()` as the browser gives it; unknown fields are dropped. */
export const webPushSubscriptionSchema = z.object({
  endpoint: z.string().trim().max(WEB_PUSH_ENDPOINT_MAX).refine(isAllowedWebPushEndpoint, "This browser's push service is not supported."),
  keys: z.object({
    p256dh: base64Url(65).refine((value) => isP256PublicKey(base64UrlDecode(value)), "Invalid push key."),
    auth: base64Url(WEB_PUSH_AUTH_BYTES),
  }),
});

export type WebPushSubscriptionInput = z.infer<typeof webPushSubscriptionSchema>;

/**
 * A short description of the browser for Account → Notifications, from the
 * user agent's browser family and system only ("Firefox on Android"); never
 * the version string itself.
 */
export function describeBrowser(userAgent: string | null | undefined): string | null {
  const ua = userAgent ?? "";
  if (!ua) return null;
  const browser = /Edg\//.test(ua) ? "Edge"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet"
      : /OPR\//.test(ua) ? "Opera"
        : /Firefox\//.test(ua) ? "Firefox"
          : /Chrome\//.test(ua) ? "Chrome"
            : /Safari\//.test(ua) ? "Safari"
              : null;
  const system = /Android/.test(ua) ? "Android"
    : /iPhone|iPad|iPod/.test(ua) ? "iOS"
      : /Mac OS X|Macintosh/.test(ua) ? "macOS"
        : /Windows/.test(ua) ? "Windows"
          : /CrOS/.test(ua) ? "ChromeOS"
            : /Linux/.test(ua) ? "Linux"
              : null;
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system;
}
