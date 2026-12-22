"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { publicRsvpResult, type PublicRsvpResult } from "@/lib/rsvpPublicResult";
import { isRegistrationRateLimited } from "@/lib/actionRateLimit";
import type { ActionResult } from "./org";

export async function submitRsvp(
  input: unknown,
): Promise<ActionResult<PublicRsvpResult>> {
  const session = await auth();
  const subject =
    typeof input === "object" && input !== null && "guestEmail" in input && typeof (input as { guestEmail?: unknown }).guestEmail === "string"
      ? (input as { guestEmail: string }).guestEmail
      : undefined;
  if (await isRegistrationRateLimited(subject)) {
    return { ok: false, error: "Too many registration attempts. Please try again shortly." };
  }
  const userId = session?.user?.id ?? null;
  const result = await submitRsvpCore(input, { userId });

  if (result.ok) {
    const orgSlug =
      typeof input === "object" &&
      input !== null &&
      "orgSlug" in input &&
      typeof (input as { orgSlug: unknown }).orgSlug === "string"
        ? (input as { orgSlug: string }).orgSlug
        : null;
    const eventSlug =
      typeof input === "object" &&
      input !== null &&
      "eventSlug" in input &&
      typeof (input as { eventSlug: unknown }).eventSlug === "string"
        ? (input as { eventSlug: string }).eventSlug
        : null;
    const eventInstanceId =
      typeof input === "object" && input !== null && "eventInstanceId" in input && typeof (input as { eventInstanceId?: unknown }).eventInstanceId === "string"
        ? (input as { eventInstanceId: string }).eventInstanceId
        : null;
    if (orgSlug) {
      if (eventSlug) revalidatePath(`/${orgSlug}/${eventSlug}`);
      if (eventInstanceId) revalidatePath(`/${orgSlug}/i/${eventInstanceId}`);
      revalidatePath(`/${orgSlug}`);
    }
  }

  if (!result.ok) return result;
  // Named fields only, as POST /api/rsvp: never the registration total, and a
  // guest's ticket goes only to the email address.
  return { ok: true, data: publicRsvpResult(result.data, { signedIn: Boolean(userId) }) };
}
