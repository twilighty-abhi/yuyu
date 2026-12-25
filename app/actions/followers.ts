"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { isUserRateLimited } from "@/lib/actionRateLimit";
import {
  announceEventToFollowersForUser,
  followOrganisationForUser,
  unfollowOrganisationForUser,
  type FollowStatus,
} from "@/lib/core/followers";
import { startOutboxWorker } from "@/lib/outboxWorker";
import type { ActionResult } from "./org";

/*
 * Follow an organisation (docs/FOLLOWERS.md): thin Server Actions over
 * lib/core/followers.ts. A guest's follow request goes through
 * `POST /api/follow` instead, because it has no session.
 */

const LIMITED = "Too many requests. Please try again later.";

/** Follow as the signed-in user: at once with a verified address, otherwise a confirmation email. */
export async function followOrganisation(input: unknown): Promise<ActionResult<{ status: FollowStatus }>> {
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "You must be signed in." };
  if (await isUserRateLimited("follow", userId)) return { ok: false, error: LIMITED };
  const result = await followOrganisationForUser(userId, input);
  if (result.ok) {
    if (result.data?.status === "confirmation_sent") startOutboxWorker();
    revalidatePath("/account/organisations");
  }
  return result;
}

/** Stop following (idempotent). */
export async function unfollowOrganisation(input: unknown): Promise<ActionResult> {
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "You must be signed in." };
  if (await isUserRateLimited("follow", userId)) return { ok: false, error: LIMITED };
  const result = await unfollowOrganisationForUser(userId, input);
  if (result.ok) revalidatePath("/account/organisations");
  return result;
}

/** "Email N followers about this event" (owners and admins: `followers.email`). At most once per event. */
export async function announceEventToFollowers(input: unknown): Promise<ActionResult<{ queued: number }>> {
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "You must be signed in." };
  if (await isUserRateLimited("followerAnnouncement", userId)) return { ok: false, error: LIMITED };
  const result = await announceEventToFollowersForUser(userId, input);
  if (result.ok) startOutboxWorker();
  return result;
}
