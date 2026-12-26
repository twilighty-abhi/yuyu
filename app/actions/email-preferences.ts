"use server";

import crypto from "crypto";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { changeAccountEmailPreferenceForUser, changePreferenceWithToken, type PreferenceChangeResult } from "@/lib/core/emailPreferences";
import { isUnsubscribeTokenShape } from "@/lib/email/unsubscribeToken";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import type { ActionResult } from "./org";

/*
 * Email preferences (docs/EMAIL_PREFERENCES.md). Thin wrappers over
 * lib/core/emailPreferences.ts:
 *
 * - `changeEmailPreference`: the public preferences page
 *   (`/email/preferences/:token`). The unsubscribe token is the only
 *   authorisation; no sign-in.
 * - `changeAccountEmailPreference`: Account → Email preferences, for the
 *   signed-in person's verified address.
 *
 * Both are rate limited per client address and per link or account, and
 * count in memory when Redis is down: an unsubscribe must not be lost to an
 * outage. Nothing is audited (see docs/DECISIONS.md), and tokens are never
 * logged or echoed back.
 */

const TOO_MANY = "Too many changes. Please wait a minute and try again.";

function subjectKey(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 32);
}

async function allowed(subject: string): Promise<boolean> {
  const ip = getClientIpFromHeaders(await headers());
  const checks = await Promise.all([
    checkRateLimitById("emailPreferences", `ip:${ip}`, { memoryWhenUnavailable: true }),
    checkRateLimitById("emailPreferences", `subject:${subjectKey(subject)}`, { memoryWhenUnavailable: true }),
  ]);
  return checks.every(Boolean);
}

/** Stop or restart emails from the preferences page. Answers with the page's new state. */
export async function changeEmailPreference(token: unknown, input: unknown): Promise<PreferenceChangeResult> {
  if (!isUnsubscribeTokenShape(token)) return { ok: false, error: "This link is not valid. Use the link in a recent email from the organiser." };
  if (!(await allowed(token))) return { ok: false, error: TOO_MANY };
  return changePreferenceWithToken(token, input);
}

/** Stop or restart an organisation's or event's emails from Account → Email preferences. */
export async function changeAccountEmailPreference(input: unknown): Promise<ActionResult> {
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "You must be signed in." };
  if (!(await allowed(`user:${userId}`))) return { ok: false, error: TOO_MANY };
  const result = await changeAccountEmailPreferenceForUser(userId, input);
  if (result.ok) revalidatePath("/account/email-preferences");
  return result;
}
