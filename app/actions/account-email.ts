"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { requireAuth } from "@/lib/permissions";
import { hasRecentAuthentication } from "@/lib/reauth";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { cancelEmailChange, confirmEmailChange, EMAIL_CHANGE_SIGN_IN_REQUIRED, requestEmailChange } from "@/lib/core/accountEmail";
import type { ActionResult } from "./org";

const RATE_LIMITED = "Too many attempts. Please try again later.";

/** Account → Email → Change: sends a confirmation link to the new address (lib/core/accountEmail.ts). */
export async function requestEmailChangeAction(input: unknown): Promise<ActionResult<{ pendingEmail: string }>> {
  const session = await requireAuth();
  if (!(await hasRecentAuthentication())) return { ok: false, error: "For your security, sign in again before changing your email address.", reauthRequired: true };
  if (await isActionRateLimited("auth", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const result = await requestEmailChange(session.user.id, input);
  if (result.ok) revalidatePath("/account");
  return result;
}

export async function cancelEmailChangeAction(): Promise<ActionResult> {
  const session = await requireAuth();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const result = await cancelEmailChange(session.user.id);
  revalidatePath("/account");
  return result;
}

const confirmSchema = z.object({ token: z.string().max(128) }).strict();

/**
 * /confirm-email: the emailed link's button. The link proves the new mailbox;
 * the session must be the account that asked for the change, which
 * `confirmEmailChange` checks again against the link. Answers rather than
 * redirecting when signed out, so the page can offer a sign-in that returns here.
 */
export async function confirmEmailChangeAction(input: unknown): Promise<ActionResult<{ email: string }>> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return { ok: false, error: EMAIL_CHANGE_SIGN_IN_REQUIRED, reauthRequired: true };
  const parsed = confirmSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "This link is invalid or has expired." };
  if (await isActionRateLimited("auth", userId)) return { ok: false, error: RATE_LIMITED };
  return confirmEmailChange(parsed.data.token, userId);
}
