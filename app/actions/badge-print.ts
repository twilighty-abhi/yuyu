"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import {
  createBadgePrintRunForUser,
  loadBadgePrintBatchForUser,
  type BadgePrintBatchResult,
  type CreateBadgePrintRunResult,
} from "@/lib/core/badgePrints";

/**
 * Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"): the Print
 * badges page's two steps. Authorisation, validation, rate limits, the
 * run's owner and lifetime checks, and audit live in the core.
 */

/** Start a print run for the people matching the filters, or reprint an earlier run. */
export async function createBadgePrintRun(input: unknown): Promise<CreateBadgePrintRunResult> {
  const session = await auth();
  const result = await createBadgePrintRunForUser(session?.user?.id ?? null, input);
  if (result.ok && input && typeof input === "object") {
    const { organisationSlug, eventId } = input as { organisationSlug?: unknown; eventId?: unknown };
    if (typeof organisationSlug === "string" && typeof eventId === "string") {
      revalidatePath(`/dashboard/${organisationSlug}/event/${eventId}/check-in/badges`);
    }
  }
  return result;
}

/** One batch of a run's badges, with their check-in QR values, for the print window. */
export async function loadBadgePrintBatch(input: unknown): Promise<BadgePrintBatchResult> {
  const session = await auth();
  return loadBadgePrintBatchForUser(session?.user?.id ?? null, input);
}
