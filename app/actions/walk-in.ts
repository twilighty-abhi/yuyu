"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { setEntryModeForUser, setStationWalkInsForUser, type EntryModeSetting } from "@/lib/core/walkInSettings";
import type { ActionResult } from "./org";

/**
 * Walk-in entry settings (docs/EVENT_GROUPS.md, "Walk-in entry").
 * Authorisation, validation, rate limiting, locking and audit live in the core.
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
