"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isActionRateLimited, isRegistrationRateLimited } from "@/lib/actionRateLimit";
import { canManageEvents, getMembership } from "@/lib/permissions";
import {
  addEventsWithManageToken,
  bookGroupPasses,
  cancelEventWithManageToken,
  cancelManyWithManageToken,
  type CancelManyOutcome,
  requestLostPass,
  type BookingOutcome,
  type PassResult,
} from "@/lib/core/groupPasses";
import { groupPagePath } from "@/lib/passTokens";

/*
 * Public event-group actions (docs/EVENT_GROUPS.md). Booking and lost-pass
 * requests are anonymous and rate limited per client IP and per email (the
 * `rsvp` bucket, as the event sign-up form; lost passes use the stricter
 * `passwordReset` bucket because they email a capability; a repeat
 * registration that re-sends the manage link draws on the same per-email
 * budget, under its own `pass-manage:` key). Manage actions
 * take the manage token as their capability and are limited per token.
 * Business rules live in lib/core/groupPasses.ts.
 */

const slugs = z.object({ orgSlug: z.string().trim().min(1).max(128), groupSlug: z.string().trim().min(1).max(128) });
const TOO_MANY = "Too many attempts. Please try again in a minute.";

/** OWNER/ADMIN of the group's organisation may use an unpublished group (preview). */
async function canPreview(userId: string | null, orgSlug: string): Promise<boolean> {
  if (!userId) return false;
  const organisation = await prisma.organisation.findUnique({ where: { slug: orgSlug }, select: { id: true } });
  if (!organisation) return false;
  return canManageEvents(await getMembership(userId, organisation.id));
}

export async function bookGroupPassesAction(input: unknown): Promise<PassResult<BookingOutcome>> {
  const target = slugs.safeParse(input);
  if (!target.success) return { ok: false, error: "Invalid registration." };
  const email = typeof (input as { contactEmail?: unknown }).contactEmail === "string" ? (input as { contactEmail: string }).contactEmail : undefined;
  if (await isRegistrationRateLimited(email)) return { ok: false, error: TOO_MANY };
  const session = await auth();
  const userId = session?.user?.id ?? null;
  const result = await bookGroupPasses(input, {
    userId,
    preview: await canPreview(userId, target.data.orgSlug),
    // Re-sending the manage link to an email that already has a booking uses
    // the same strict per-email budget as lost-pass requests (its own key, so
    // it never spends the person's account password-reset budget).
    allowManageLinkEmail: async (contactEmail) => !(await isActionRateLimited("passwordReset", `pass-manage:${contactEmail}`)),
  });
  if (result.ok) revalidatePath(groupPagePath(target.data.orgSlug, target.data.groupSlug));
  return result;
}

export async function lostPassAction(input: unknown): Promise<PassResult<{ message: string }>> {
  const email = typeof (input as { email?: unknown })?.email === "string" ? (input as { email: string }).email : undefined;
  if (await isActionRateLimited("passwordReset", email ? `pass-manage:${email.trim().toLowerCase()}` : undefined)) return { ok: false, error: TOO_MANY };
  return requestLostPass(input);
}

const manageTarget = z.object({ token: z.string().min(1).max(128) });

export async function manageAddEventsAction(input: unknown): Promise<PassResult<{ waitlisted: string[] }>> {
  const parsed = manageTarget.passthrough().safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isRegistrationRateLimited(parsed.data.token)) return { ok: false, error: TOO_MANY };
  const { token, ...rest } = parsed.data;
  const result = await addEventsWithManageToken(token, rest);
  if (result.ok) revalidatePath("/pass", "layout");
  return result;
}

export async function manageCancelEventAction(input: unknown): Promise<PassResult> {
  const parsed = manageTarget.passthrough().safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isRegistrationRateLimited(parsed.data.token)) return { ok: false, error: TOO_MANY };
  const { token, ...rest } = parsed.data;
  const result = await cancelEventWithManageToken(token, rest);
  if (result.ok) revalidatePath("/pass", "layout");
  return result;
}

/** Cancels every event for one person (`passId`) or for the whole booking. Rate limited once per request. */
export async function manageCancelManyAction(input: unknown): Promise<PassResult<CancelManyOutcome>> {
  const parsed = manageTarget.passthrough().safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isActionRateLimited("rsvp", parsed.data.token)) return { ok: false, error: TOO_MANY };
  const { token, ...rest } = parsed.data;
  const result = await cancelManyWithManageToken(token, rest);
  if (result.ok) revalidatePath("/pass", "layout");
  return result;
}
