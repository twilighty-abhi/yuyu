"use server";

import { auth } from "@/lib/auth";
import type { ActionResult } from "./org";
import {
  checkInBookingForUser,
  checkInByRsvpIdForUser,
  checkInByTokenForUser,
  downloadOfflineCheckInRosterForUser,
  loadRecentCheckInsForUser,
  lookupAttendeesForCheckInForUser,
  previewCheckInByRsvpIdForUser,
  previewCheckInByTokenForUser,
  syncOfflineCheckInsForUser,
  undoCheckInForUser,
  previewWalkInForUser,
  admitWalkInForUser,
  fastScanForUser,
  type WalkInPreviewData,
  type WalkInResultData,
  type BookingCheckInData,
  type CheckInPreviewData,
  type CheckInResultData,
  type LookupRow,
  type OfflineCheckInRosterRow,
} from "@/lib/core/checkin";
import type { RecentCheckInsPage } from "@/lib/checkInRecent";

/*
 * Thin Server Action wrappers. The check-in rules live in lib/core/checkin.ts
 * and are shared with the mobile API, so both surfaces behave identically.
 */

export type { BookingCheckInData, CheckInPreviewData, CheckInResultData, LookupRow, OfflineCheckInRosterRow, WalkInPreviewData, WalkInResultData };

async function currentUserId() {
  const session = await auth();
  return session?.user?.id ?? null;
}

export async function previewCheckInByToken(input: unknown): Promise<ActionResult<CheckInPreviewData>> {
  return previewCheckInByTokenForUser(await currentUserId(), input);
}

export async function checkInByToken(input: unknown): Promise<ActionResult<CheckInResultData>> {
  return checkInByTokenForUser(await currentUserId(), input);
}

export async function undoCheckIn(input: unknown): Promise<ActionResult<{ walkInRemoved: boolean }>> {
  return undoCheckInForUser(await currentUserId(), input);
}

/** Walk-in entry (docs/EVENT_GROUPS.md): what adding this pass at the door would do. */
export async function previewWalkIn(input: unknown): Promise<ActionResult<WalkInPreviewData>> {
  return previewWalkInForUser(await currentUserId(), input);
}

/** Walk-in entry: add (or confirm from the waitlist) and check in, in one transaction. */
export async function admitWalkIn(input: unknown): Promise<ActionResult<WalkInResultData>> {
  return admitWalkInForUser(await currentUserId(), input);
}

/** Fast scan mode: check in (or add a walk-in) in one step, without a confirm tap. */
export async function fastScan(input: unknown): Promise<ActionResult<WalkInResultData>> {
  return fastScanForUser(await currentUserId(), input);
}

export async function downloadOfflineCheckInRoster(
  input: unknown,
): Promise<ActionResult<{ generatedAt: string; rows: OfflineCheckInRosterRow[] }>> {
  return downloadOfflineCheckInRosterForUser(await currentUserId(), input);
}

export async function syncOfflineCheckIns(
  input: unknown,
): Promise<ActionResult<{ syncedIds: string[]; alreadyCheckedInIds: string[]; failed: { rsvpId: string; error: string }[] }>> {
  return syncOfflineCheckInsForUser(await currentUserId(), input);
}

export async function lookupAttendeesForCheckIn(input: unknown): Promise<ActionResult<{ rows: LookupRow[] }>> {
  return lookupAttendeesForCheckInForUser(await currentUserId(), input);
}

export async function previewCheckInByRsvpId(input: unknown): Promise<ActionResult<CheckInPreviewData>> {
  return previewCheckInByRsvpIdForUser(await currentUserId(), input);
}

export async function checkInByRsvpId(input: unknown): Promise<ActionResult<CheckInResultData>> {
  return checkInByRsvpIdForUser(await currentUserId(), input);
}

export async function loadRecentCheckIns(input: unknown): Promise<ActionResult<RecentCheckInsPage>> {
  return loadRecentCheckInsForUser(await currentUserId(), input);
}

/** "Check in all" for an event-group booking at the desk. */
export async function checkInBooking(input: unknown): Promise<ActionResult<BookingCheckInData>> {
  return checkInBookingForUser(await currentUserId(), input);
}
