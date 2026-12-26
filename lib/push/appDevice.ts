import { z } from "@/lib/zod";

/*
 * Push devices of the Yuyu apps (docs/PUSH_NOTIFICATIONS.md, part 2). The
 * Android app registers a Firebase Cloud Messaging registration token and the
 * iOS app an Apple Push Notification service device token. Both are bearer
 * values: whoever holds one, with the matching server credentials, can send
 * that phone notifications. They are checked for shape here, stored only as
 * ciphertext (lib/push/secrets.ts) and found again by a SHA-256 digest.
 * Pure and client-safe.
 */

export const APP_PUSH_PLATFORMS = ["android", "ios"] as const;
export type AppPushPlatform = (typeof APP_PUSH_PLATFORMS)[number];

/** FCM registration tokens: letters, digits, `-`, `_` and `:`, typically about 160 characters. */
const FCM_TOKEN = /^[A-Za-z0-9_:-]{32,1024}$/;
/** APNs device tokens: hex, 32 bytes today; Apple says not to rely on the length. */
const APNS_TOKEN = /^[0-9A-Fa-f]{64,200}$/;
export const APP_PUSH_TOKEN_MAX = 1024;

export function isAppPushPlatform(value: unknown): value is AppPushPlatform {
  return typeof value === "string" && (APP_PUSH_PLATFORMS as readonly string[]).includes(value);
}

/** The token in its stored form (APNs tokens lower-case), or null when it has the wrong shape for the platform. */
export function normaliseAppPushToken(platform: AppPushPlatform, token: string): string | null {
  const value = token.trim();
  if (platform === "ios") return APNS_TOKEN.test(value) ? value.toLowerCase() : null;
  return FCM_TOKEN.test(value) ? value : null;
}

/** What the digest is taken over: the platform keeps an Android and an iOS token apart. */
export function appPushTokenDigestInput(platform: AppPushPlatform, normalisedToken: string): string {
  return `${platform}:${normalisedToken}`;
}

/** The app's own description of the phone ("Pixel 8"), shown to its owner only. */
export const APP_DEVICE_LABEL_MAX = 80;

export function appDeviceLabel(platform: AppPushPlatform, deviceName: string | null | undefined): string {
  const app = platform === "ios" ? "iOS app" : "Android app";
  const name = (deviceName ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!name) return app;
  const suffix = ` (${app})`;
  const room = APP_DEVICE_LABEL_MAX - suffix.length;
  const clipped = Array.from(name).length > room ? `${Array.from(name).slice(0, room - 1).join("").trimEnd()}…` : name;
  return `${clipped}${suffix}`;
}

export const appPushRegistrationSchema = z.object({
  platform: z.enum(APP_PUSH_PLATFORMS),
  token: z.string().trim().min(1).max(APP_PUSH_TOKEN_MAX),
  deviceName: z.string().trim().max(120).optional(),
}).strict();
