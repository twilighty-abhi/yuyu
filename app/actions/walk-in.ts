"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { createDoorLinkForUser, setDoorWindowForUser, setEntryModeForUser, setStationWalkInsForUser, turnOffDoorLinkForUser, type DoorLinkState, type EntryModeSetting } from "@/lib/core/walkInSettings";
import { addWalkInForUser, type AddedWalkIn } from "@/lib/core/standaloneWalkInsDesk";
import type { ActionResult } from "./org";

/**
 * Walk-in entry settings (docs/EVENT_GROUPS.md, "Walk-in entry"), the door
 * registration link and Add walk-in at the desk (docs/FEATURES.md,
 * "On-the-spot registration"). Authorisation, validation, rate limiting,
 * locking and audit live in the cores.
 */

function revalidateEvent(input: unknown) {
  if (!input || typeof input !== "object") return;
  const { organisationSlug, eventId } = input as { organisationSlug?: unknown; eventId?: unknown };
  if (typeof organisationSlug === "string" && typeof eventId === "string") {
    revalidatePath(`/dashboard/${organisationSlug}/event/${eventId}`, "layout");
  }
}

export async function setEntryMode(input: unknown): Promise<ActionResult<EntryModeSetting>> {
  const session = await auth();
  const result = await setEntryModeForUser(session?.user?.id ?? null, input);
  if (result.ok) revalidateEvent(input);
  return result;
}

export async function setStationWalkIns(input: unknown): Promise<ActionResult<EntryModeSetting>> {
  const session = await auth();
  const result = await setStationWalkInsForUser(session?.user?.id ?? null, input);
  if (result.ok) revalidateEvent(input);
  return result;
}

/** Creates or replaces the door registration link. The returned path holds the raw key: show it once, never store it. */
export async function createDoorLink(input: unknown): Promise<ActionResult<{ path: string; replaced: boolean; state: DoorLinkState }>> {
  const session = await auth();
  const result = await createDoorLinkForUser(session?.user?.id ?? null, input);
  if (result.ok) revalidateEvent(input);
  return result;
}

export async function setDoorWindow(input: unknown): Promise<ActionResult<DoorLinkState>> {
  const session = await auth();
  const result = await setDoorWindowForUser(session?.user?.id ?? null, input);
  if (result.ok) revalidateEvent(input);
  return result;
}

export async function turnOffDoorLink(input: unknown): Promise<ActionResult<DoorLinkState>> {
  const session = await auth();
  const result = await turnOffDoorLinkForUser(session?.user?.id ?? null, input);
  if (result.ok) revalidateEvent(input);
  return result;
}

/** Add walk-in at the signed-in desk: registered, confirmed and checked in in one transaction. */
export async function addWalkIn(input: unknown): Promise<ActionResult<AddedWalkIn>> {
  const session = await auth();
  const result = await addWalkInForUser(session?.user?.id ?? null, input, { source: "online" });
  if (result.ok) revalidateEvent(input);
  return result;
}
