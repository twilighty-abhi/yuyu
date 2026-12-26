"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { BellOff, BellRing } from "lucide-react";
import { findPushDevice, removePushDevice, setPushDeviceCategories, subscribePushDevice } from "@/app/actions/push";
import { useToast } from "@/components/feedback/ToastProvider";
import { Button } from "@/components/ui/button";
import { Callout, Card, CardHeader, Chip } from "@/components/ui/display";
import { PushCategoryChoices } from "@/components/push/PushCategoryChoices";
import { currentBrowserSubscription, useBrowserPushSupport, subscribeThisBrowser, subscriptionInput, type BrowserPushSupport } from "@/lib/push/browser.client";
import { PUSH_CATEGORIES, type PushCategory } from "@/lib/push/categories";

/*
 * Account → Notifications (docs/PUSH_NOTIFICATIONS.md): turn notifications
 * on or off in this browser, and choose per device which categories it gets.
 * The server returns device descriptions and ids only, never endpoints.
 */

export type AccountPushDevice = {
  id: string;
  label: string | null;
  platform: string;
  addedLabel: string;
  lastLabel: string | null;
  mutedCategories: PushCategory[];
};

const UNSUPPORTED: Record<Exclude<BrowserPushSupport, "supported">, string> = {
  unsupported: "This browser can't show notifications from websites.",
  "needs-install": "On iPhone and iPad, add this site to your Home Screen first (Share, then Add to Home Screen), open it from there and come back to this page.",
  denied: "Notifications are blocked for this site in your browser settings. Allow them there, then reload this page.",
};

function deviceName(device: AccountPushDevice) {
  if (device.label) return device.label;
  return device.platform === "web" ? "A browser" : device.platform === "ios" ? "iPhone or iPad app" : "Android app";
}

/** `publicKey` is null when web push is off and only the app channels are on: browsers then can't turn it on. */
export function AccountPushSettings({ publicKey, devices }: { publicKey: string | null; devices: AccountPushDevice[] }) {
  const router = useRouter();
  const { showToast } = useToast();
  const detected = useBrowserPushSupport();
  const [denied, setDenied] = useState(false);
  const support: BrowserPushSupport | null = denied ? "denied" : detected;
  const [thisDeviceId, setThisDeviceId] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (detected !== "supported" || !publicKey) return;
    let current = true;
    void (async () => {
      const subscription = await currentBrowserSubscription().catch(() => null);
      // Only a browser that still allows notifications can be turned back on.
      if (!subscription || !current || Notification.permission !== "granted") return;
      const result = await findPushDevice({ endpoint: subscription.endpoint }).catch(() => null);
      if (!current || !result?.ok) return;
      setThisDeviceId(result.data?.device?.id ?? null);
      // A device that went off with a password or sign-in change is on again: show it in the list.
      if (result.data?.refreshed) router.refresh();
    })();
    return () => {
      current = false;
    };
  }, [detected, publicKey, router]);

  const turnOn = () =>
    startTransition(async () => {
      if (!publicKey) return;
      const outcome = await subscribeThisBrowser(publicKey);
      if (!outcome.ok) {
        if (outcome.reason === "denied") setDenied(true);
        showToast(outcome.reason === "denied" ? UNSUPPORTED.denied : "Notifications could not be turned on in this browser.", "error");
        return;
      }
      const result = await subscribePushDevice({ subscription: subscriptionInput(outcome.subscription) });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      setThisDeviceId(result.data?.device.id ?? null);
      showToast("Notifications are on in this browser", "success");
      router.refresh();
    });

  const remove = (deviceId: string) =>
    startTransition(async () => {
      const result = await removePushDevice({ deviceId });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      if (deviceId === thisDeviceId) setThisDeviceId(null);
      showToast("Notifications are off on that device", "success");
      router.refresh();
    });

  const choose = (deviceId: string, muted: PushCategory[]) =>
    startTransition(async () => {
      const result = await setPushDeviceCategories({ deviceId, mutedCategories: muted });
      if (!result.ok) showToast(result.error, "error");
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-6">
      <Card as="section" className="rounded-2xl" aria-labelledby="push-this-browser">
        <CardHeader
          title={<span id="push-this-browser">This browser</span>}
          description="Get a notification on this device when something changes for you: you're in, an event is cancelled or moved, a session you starred moves, and messages from organisers. Email keeps arriving as before."
        />
        {!publicKey ? (
          <Callout tone="info">Notifications in the browser are not available on this site. Turn them on in the Yuyu app instead.</Callout>
        ) : support === null ? null : support !== "supported" ? (
          <Callout tone="info">{UNSUPPORTED[support]}</Callout>
        ) : thisDeviceId ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-body-ui text-ink" data-testid="push-this-browser-state">
              <BellRing aria-hidden className="size-4 text-ink-muted" /> Notifications are on in this browser.
            </p>
            <Button variant="secondary" size="sm" loading={pending} onClick={() => remove(thisDeviceId)}>
              <BellOff aria-hidden className="size-4" /> Turn off here
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-body-ui text-ink-secondary" data-testid="push-this-browser-state">Notifications are off in this browser.</p>
            <Button variant="primary" size="sm" loading={pending} onClick={turnOn}>
              <BellRing aria-hidden className="size-4" /> Turn on notifications
            </Button>
          </div>
        )}
      </Card>

      <Card as="section" className="rounded-2xl" aria-labelledby="push-devices">
        <CardHeader
          title={<span id="push-devices">Your devices</span>}
          description="Each device keeps its own choices. A device you don't use any more stops by itself after notifications fail to reach it a few times."
        />
        {devices.length === 0 ? (
          <p className="text-body-ui text-ink-secondary">No devices get notifications yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {devices.map((device) => (
              <li key={device.id} className="flex flex-col gap-4 py-4 first:pt-0 last:pb-0" data-testid="push-device">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-2 text-label text-ink">
                      {deviceName(device)}
                      {device.id === thisDeviceId ? <Chip size="sm" tone="accent">This browser</Chip> : null}
                    </p>
                    <p className="text-caption text-ink-muted">
                      Added {device.addedLabel}
                      {device.lastLabel ? ` · last notification ${device.lastLabel}` : " · no notification yet"}
                    </p>
                  </div>
                  <Button variant="dangerQuiet" size="sm" disabled={pending} onClick={() => remove(device.id)}>
                    Remove
                  </Button>
                </div>
                <PushCategoryChoices
                  idPrefix={`push-${device.id}`}
                  categories={PUSH_CATEGORIES}
                  muted={device.mutedCategories}
                  disabled={pending}
                  onChange={(muted) => choose(device.id, muted)}
                />
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
