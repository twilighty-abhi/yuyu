import type { Metadata } from "next";
import { requireAuth } from "@/lib/permissions";
import { listAccountPushDevices } from "@/lib/core/push";
import { getWebPushPublicKey } from "@/lib/push/settings";
import { isPushEnabled } from "@/lib/push/appSettings";
import { formatRelativeTime } from "@/lib/format/datetime";
import { Callout } from "@/components/ui/display";
import { AccountPushSettings } from "@/components/push/AccountPushSettings";

export const metadata: Metadata = { title: "Notifications" };

/**
 * Account → Notifications (docs/PUSH_NOTIFICATIONS.md): push notifications
 * on the signed-in person's own browsers and apps. Device descriptions,
 * dates and choices only reach the browser, never an endpoint.
 */
export default async function AccountNotificationsPage() {
  const session = await requireAuth();
  // Browsers need web push; the device list also shows the Yuyu apps' phones
  // when only the app channels are on.
  const [publicKey, anyChannel] = await Promise.all([getWebPushPublicKey(), isPushEnabled()]);
  if (!anyChannel) {
    return <Callout tone="info">Push notifications are not available on this site. Emails about your registrations keep arriving as usual.</Callout>;
  }
  const devices = await listAccountPushDevices(session.user.id);
  const now = new Date();
  return (
    <AccountPushSettings
      publicKey={publicKey}
      devices={devices.map((device) => ({
        id: device.id,
        label: device.label,
        platform: device.platform,
        addedLabel: formatRelativeTime(new Date(device.createdAt), "UTC", now),
        lastLabel: device.lastSuccessAt ? formatRelativeTime(new Date(device.lastSuccessAt), "UTC", now) : null,
        mutedCategories: device.mutedCategories,
      }))}
    />
  );
}
