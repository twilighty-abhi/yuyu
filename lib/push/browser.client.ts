/*
 * Web push in the browser (docs/PUSH_NOTIFICATIONS.md). The service worker
 * at /sw.js is registered for the whole site (scope "/") so notifications
 * work from the ticket page, the account pages and the installed app alike.
 * Only the server stores who a subscription belongs to; this file never
 * keeps the endpoint anywhere but in the browser's own push manager.
 */

import { useSyncExternalStore } from "react";

export type BrowserPushSupport = "supported" | "unsupported" | "needs-install" | "denied";

const noSubscription = () => () => undefined;

/** What this browser can do, read after hydration (null while server rendering). */
export function useBrowserPushSupport(): BrowserPushSupport | null {
  return useSyncExternalStore(noSubscription, browserPushSupport, () => null);
}

export function browserPushSupport(): BrowserPushSupport {
  if (typeof window === "undefined") return "unsupported";
  const hasApis = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  if (!hasApis) {
    // iOS and iPadOS offer web push only to a site added to the home screen (16.4 and later).
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    return ios ? "needs-install" : "unsupported";
  }
  if (Notification.permission === "denied") return "denied";
  return "supported";
}

function applicationServerKey(publicKey: string): Uint8Array<ArrayBuffer> {
  const padded = `${publicKey}${"=".repeat((4 - (publicKey.length % 4)) % 4)}`.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

async function activeRegistration(): Promise<ServiceWorkerRegistration> {
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  if (registration.active) return registration;
  const worker = registration.installing ?? registration.waiting;
  if (worker) {
    await new Promise<void>((resolve) => {
      const done = () => {
        if (worker.state === "activated" || worker.state === "redundant") resolve();
      };
      worker.addEventListener("statechange", done);
      done();
      setTimeout(resolve, 10_000);
    });
  }
  return registration;
}

/** This browser's subscription for the site, if any, without asking for anything. */
export async function currentBrowserSubscription(): Promise<PushSubscription | null> {
  if (browserPushSupport() !== "supported") return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  if (!registration || registration.scope !== new URL("/", window.location.origin).href) return null;
  return registration.pushManager.getSubscription();
}

function sameKey(subscription: PushSubscription, publicKey: string): boolean {
  const current = subscription.options.applicationServerKey;
  if (!current) return false;
  const expected = applicationServerKey(publicKey);
  const actual = new Uint8Array(current);
  return actual.length === expected.length && actual.every((byte, index) => byte === expected[index]);
}

export type SubscribeOutcome = { ok: true; subscription: PushSubscriptionJSON } | { ok: false; reason: "denied" | "unsupported" | "failed" };

/**
 * Asks for permission (only after the person pressed a button) and returns
 * the subscription for this site's key, replacing one made with an old key.
 */
export async function subscribeThisBrowser(publicKey: string): Promise<SubscribeOutcome> {
  const support = browserPushSupport();
  if (support === "denied") return { ok: false, reason: "denied" };
  if (support !== "supported") return { ok: false, reason: "unsupported" };
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return { ok: false, reason: permission === "denied" ? "denied" : "failed" };
    const registration = await activeRegistration();
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && !sameKey(subscription, publicKey)) {
      await subscription.unsubscribe().catch(() => false);
      subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationServerKey(publicKey) });
    return { ok: true, subscription: subscription.toJSON() };
  } catch {
    return { ok: false, reason: "failed" };
  }
}

/** The subscription in the shape the server actions take. */
export function subscriptionInput(subscription: PushSubscriptionJSON) {
  return { endpoint: subscription.endpoint ?? "", keys: { p256dh: subscription.keys?.p256dh ?? "", auth: subscription.keys?.auth ?? "" } };
}
