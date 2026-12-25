"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import type { ActionResult } from "./org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { deleteProposalReview, saveProposalReview } from "@/lib/core/proposalReviews";

/*
 * Server Actions for reviewing call-for-speakers proposals
 * (docs/SPEAKER_CALL.md, "Reviewing proposals"). Thin wrappers: access
 * (`events.manage` or the event's `REVIEW_PROPOSALS` grant), validation,
 * the speaker-on rule and audit live in lib/core/proposalReviews.ts; these
 * add the per-user rate limit and refresh the review pages.
 */

const TOO_MANY = "Too many changes. Please try again in a minute.";

function refresh(input: unknown) {
  const target = input as { organisationSlug?: unknown; eventId?: unknown; proposalId?: unknown } | null;
  if (target && typeof target.organisationSlug === "string" && typeof target.eventId === "string") {
    const list = `/dashboard/${target.organisationSlug}/event/${target.eventId}/proposals`;
    revalidatePath(list);
    if (typeof target.proposalId === "string") revalidatePath(`${list}/${target.proposalId}`);
  }
}

async function run<T>(input: unknown, fn: (userId: string | null, input: unknown) => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  const userId = (await auth())?.user?.id ?? null;
  if (userId && (await isActionRateLimited("action", userId))) return { ok: false, error: TOO_MANY };
  const result = await fn(userId, input);
  if (result.ok) refresh(input);
  return result;
}

export async function saveProposalReviewAction(input: unknown) {
  return run(input, saveProposalReview);
}

export async function deleteProposalReviewAction(input: unknown) {
  return run(input, deleteProposalReview);
}
