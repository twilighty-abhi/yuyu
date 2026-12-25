"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { saveBadgeDesignForUser } from "@/lib/core/badgeDesigns";
import type { SaveBadgeDesignResult } from "@/lib/badgeDesign";

/**
 * "Save for all desks" in the badge designer (docs/FEATURES.md, "Badge
 * printing"). Authorisation, validation, rate limiting, the version check
 * and audit live in the core.
 */
export async function saveBadgeDesign(input: unknown): Promise<SaveBadgeDesignResult> {
  const session = await auth();
  const result = await saveBadgeDesignForUser(session?.user?.id ?? null, input);
  if (result.ok && input && typeof input === "object") {
    const { organisationSlug, eventId } = input as { organisationSlug?: unknown; eventId?: unknown };
    if (typeof organisationSlug === "string" && typeof eventId === "string") {
      revalidatePath(`/dashboard/${organisationSlug}/event/${eventId}/check-in`);
    }
  }
  return result;
}
