"use server";

import { auth } from "@/lib/auth";
import type { ActionResult } from "./org";
import {
  checkInToListForUser,
  createCheckInListForUser,
  listRosterPageForUser,
  lookupListAttendeesForUser,
  reorderCheckInListsForUser,
  undoListCheckInForUser,
  updateCheckInListForUser,
  type CheckInListSummary,
  type ListCheckInResultData,
  type ListLookupRow,
} from "@/lib/core/checkinLists";
import type { ListRosterPage } from "@/lib/eventDashboard/checkInLists";
import {
  checkInToRoomForUser,
  setCheckInListStationForUser,
  setSessionCheckInForUser,
  setStationSessionCheckInForUser,
  type RoomCheckInResultData,
  type RoomWindow,
  type SessionCheckInSetting,
} from "@/lib/core/sessionCheckIn";

/*
 * Thin Server Action wrappers for custom check-in lists. The rules live in
 * lib/core/checkinLists.ts so the mobile API can reuse them unchanged.
 */

export type { CheckInListSummary, ListCheckInResultData, ListLookupRow, RoomCheckInResultData, RoomWindow, SessionCheckInSetting };

async function currentUserId() {
  const session = await auth();
  return session?.user?.id ?? null;
}

export async function createCheckInList(input: unknown): Promise<ActionResult<CheckInListSummary>> {
  return createCheckInListForUser(await currentUserId(), input);
}

export async function updateCheckInList(input: unknown): Promise<ActionResult<CheckInListSummary>> {
  return updateCheckInListForUser(await currentUserId(), input);
}

export async function reorderCheckInLists(input: unknown): Promise<ActionResult> {
  return reorderCheckInListsForUser(await currentUserId(), input);
}

export async function checkInToList(input: unknown): Promise<ActionResult<ListCheckInResultData>> {
  return checkInToListForUser(await currentUserId(), input);
}

export async function undoListCheckIn(input: unknown): Promise<ActionResult> {
  return undoListCheckInForUser(await currentUserId(), input);
}

export async function lookupListAttendees(input: unknown): Promise<ActionResult<{ rows: ListLookupRow[] }>> {
  return lookupListAttendeesForUser(await currentUserId(), input);
}

export async function loadListRosterPage(input: unknown): Promise<ActionResult<ListRosterPage>> {
  return listRosterPageForUser(await currentUserId(), input);
}

/* Session check-in (docs/SESSION_CHECK_IN.md): rules in lib/core/sessionCheckIn.ts. */

export async function setSessionCheckIn(input: unknown): Promise<ActionResult<SessionCheckInSetting>> {
  return setSessionCheckInForUser(await currentUserId(), input);
}

export async function setStationSessionCheckIn(input: unknown): Promise<ActionResult<{ stationSessionCheckIn: boolean }>> {
  return setStationSessionCheckInForUser(await currentUserId(), input);
}

export async function setCheckInListStation(input: unknown): Promise<ActionResult<CheckInListSummary>> {
  return setCheckInListStationForUser(await currentUserId(), input);
}

export async function checkInToRoom(input: unknown): Promise<ActionResult<RoomCheckInResultData>> {
  return checkInToRoomForUser(await currentUserId(), input);
}
