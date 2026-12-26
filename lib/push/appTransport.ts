import type { WebPushOutcome } from "@/lib/push/send";

/*
 * What the push worker hands an app channel (FCM for Android, APNs for iOS;
 * docs/PUSH_NOTIFICATIONS.md, part 2). One transport serves one worker pass
 * and is closed at its end, so APNs keeps one HTTP/2 connection for the
 * pass. Outcomes are the web push ones: sent, gone (delete the device),
 * retry, or failed.
 */

export type AppPushMessage = {
  /** The device token, decrypted for this request only. Never log it. */
  token: string;
  title: string;
  body: string;
  /** A path on this site; the app opens it. */
  url: string;
  kind: string;
  /** The PushMessage id: lets the app replace a repeat of the same notification. */
  tag: string;
  ttlSeconds: number;
  expiresAt: Date;
  urgency: "normal" | "high";
};

export type AppPushTransport = {
  send(message: AppPushMessage): Promise<WebPushOutcome>;
  close(): void | Promise<void>;
};

/** The data an app gets beside the visible text: where to go, never a token. */
export function appPushData(message: AppPushMessage): Record<string, string> {
  return { url: message.url, kind: message.kind, tag: message.tag };
}

/** A safe `lastError`: the status and, when known, the service's short reason code. */
export function appPushReason(status: number, code: string | null): string {
  return code ? `HTTP ${status} ${code}` : `HTTP ${status}`;
}
