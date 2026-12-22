"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { setDailyCheckInForUser, type DailyCheckInSetting } from "@/lib/core/checkInDays";
import type { ActionResult } from "./org";

/**
 * "Separate check-in for each day" (docs/DAILY_CHECK_IN.md). Authorisation,
 * validation, rate limiting, locking and audit live in the core.
 */
export async function setDailyCheckIn(input: unknown): Promise<ActionResult<DailyCheckInSetting>> {
  const session = await auth();
  const result = await setDailyCheckInForUser(session?.user?.id ?? null, input);
  if (result.ok && input && typeof input === "object") {
    const { organisationSlug, eventId } = input as { organisationSlug?: unknown; eventId?: unknown };
    if (typeof organisationSlug === "string" && typeof eventId === "string") {
      revalidatePath(`/dashboard/${organisationSlug}/event/${eventId}`, "layout");
    }
  }
  return result;
}
