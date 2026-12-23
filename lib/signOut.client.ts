import { signOut } from "next-auth/react";
import { clearOfflineCheckInRosters } from "@/lib/offline-checkin.client";

/**
 * Every sign-out in the app goes through this: it first removes the offline
 * check-in rosters saved in this browser (attendee names, emails and answers;
 * docs/SECURITY.md), then signs out as `next-auth/react` does.
 */
export async function signOutAndClearDevice(options?: Parameters<typeof signOut>[0]) {
  await clearOfflineCheckInRosters();
  return signOut(options);
}
