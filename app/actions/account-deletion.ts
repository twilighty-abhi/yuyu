"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { requireAuth, requireSuperAdminMfa } from "@/lib/permissions";
import { hasRecentAuthentication } from "@/lib/reauth";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { cancelAccountDeletionForSupport, keepAccount, requestAccountDeletion, startAccountDeletionForSupport } from "@/lib/core/accountDeletion";
import type { ActionResult } from "./org";

const RATE_LIMITED = "Too many attempts. Please try again later.";

/** Account → Security → Delete account (lib/core/accountDeletion.ts). Needs a sign-in within the last 10 minutes. */
export async function requestAccountDeletionAction(input: unknown): Promise<ActionResult<{ deleteAt: string }>> {
  const session = await requireAuth();
  if (!(await hasRecentAuthentication())) return { ok: false, error: "For your security, sign in again before deleting your account.", reauthRequired: true };
  if (await isActionRateLimited("auth", session.user.id)) return { ok: false, error: RATE_LIMITED };
  try {
    return await requestAccountDeletion(session.user.id, input);
  } catch {
    return { ok: false, error: "Account deletion is temporarily unavailable. Please try again." };
  }
}

const keepSchema = z.object({ token: z.string().max(128) }).strict();

/** The Keep my account link (/keep-account). No session: the emailed link is the proof. */
export async function keepAccountAction(input: unknown): Promise<ActionResult> {
  const parsed = keepSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "This link is invalid or has expired." };
  // Per client address and per link, like the password reset and verification links.
  if (await isActionRateLimited("auth", parsed.data.token)) return { ok: false, error: RATE_LIMITED };
  return keepAccount(parsed.data.token);
}

const supportSchema = z.object({ userId: z.string().trim().min(1).max(64) }).strict();

/** Super admin → Users → a person → Start deletion: a support request, audited with the super admin as actor. */
export async function startSupportAccountDeletion(input: unknown): Promise<ActionResult<{ deleteAt: string }>> {
  const session = await requireSuperAdminMfa();
  const parsed = supportSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Account not found." };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const result = await startAccountDeletionForSupport(session.user.id, parsed.data.userId);
  revalidatePath("/super-admin", "layout");
  return result;
}

/** Super admin → Pending deletions → Cancel deletion. */
export async function cancelSupportAccountDeletion(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  const parsed = supportSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Account not found." };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const result = await cancelAccountDeletionForSupport(session.user.id, parsed.data.userId);
  revalidatePath("/super-admin", "layout");
  return result;
}
