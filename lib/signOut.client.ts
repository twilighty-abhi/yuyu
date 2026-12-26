import { signOut } from "next-auth/react";
import { clearOfflineCheckInRosters } from "@/lib/offline-checkin.client";
import { currentBrowserSubscription } from "@/lib/push/browser.client";

/**
 * This browser stops getting the account's push notifications
 * (docs/PUSH_NOTIFICATIONS.md): the server forgets the account's device. The
 * browser's own subscription stays, in case a guest ticket on this browser
 * uses it. Best effort and quick: signing out never waits long for it.
 */
async function forgetAccountPushDevice() {
  try {
    const subscription = await currentBrowserSubscription();
    if (!subscription) return;
    // Loaded only when a browser has a subscription, so sign-out stays light everywhere else.
    const { removePushDevice } = await import("@/app/actions/push");
    await Promise.race([removePushDevice({ endpoint: subscription.endpoint }), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {
    // Signing out goes on; "sign out everywhere" also stops this browser's notifications.
  }
}

/**
 * Every sign-out in the app goes through this: it first removes the offline
 * check-in rosters saved in this browser (attendee names, emails and answers;
 * docs/SECURITY.md) and this browser's push device for the account, then
 * signs out as `next-auth/react` does.
 */
export async function signOutAndClearDevice(options?: Parameters<typeof signOut>[0]) {
  await clearOfflineCheckInRosters();
  await forgetAccountPushDevice();
  return signOut(options);
}
