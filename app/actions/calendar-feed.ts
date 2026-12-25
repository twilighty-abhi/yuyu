"use server";

import { revalidatePath } from "next/cache";
import type { ActionResult } from "./org";
import { requireAuth } from "@/lib/permissions";
import { getRequestOrigin } from "@/lib/publicUrl";
import { createPersonalCalendarFeedForUser, revokePersonalCalendarFeedForUser } from "@/lib/core/calendarFeeds";

/*
 * Account → Registrations → "Subscribe in your calendar" (docs/FEATURES.md,
 * "Calendar feeds"). Thin wrappers: the signed-in user comes from the
 * session and the work is in lib/core/calendarFeeds.ts. Neither action takes
 * input, so there is nothing to validate beyond the session.
 */

/** Make the caller's personal feed link, or replace it. The URL is returned once and never stored. */
export async function createPersonalCalendarFeed(): Promise<ActionResult<{ feedUrl: string; replaced: boolean }>> {
  const session = await requireAuth();
  const result = await createPersonalCalendarFeedForUser(session.user.id, await getRequestOrigin());
  if (result.ok) revalidatePath("/account/registrations");
  return result;
}

/** Turn the caller's personal feed off. */
export async function revokePersonalCalendarFeed(): Promise<ActionResult<{ removed: boolean }>> {
  const session = await requireAuth();
  const result = await revokePersonalCalendarFeedForUser(session.user.id);
  if (result.ok) revalidatePath("/account/registrations");
  return result;
}
