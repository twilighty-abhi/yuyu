"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { after } from "next/server";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { isGroupBookingRateLimited, isPassManageLinkRateLimited, isRegistrationRateLimited } from "@/lib/actionRateLimit";
import { REGISTRATION_DAILY_LIMIT_MESSAGE, recordGuestConfirmation } from "@/lib/rateLimit";
import { canManageEvents, getMembership } from "@/lib/permissions";
import {
  addEventsWithManageToken,
  bookGroupPasses,
  MAX_EVENTS_PER_PERSON,
  MAX_REGISTRATIONS_PER_BOOKING,
  registrationsInBooking,
  cancelEventWithManageToken,
  cancelManyWithManageToken,
  type CancelManyOutcome,
  requestLostPass,
  type BookingOutcome,
  type PassResult,
} from "@/lib/core/groupPasses";
import { groupPagePath } from "@/lib/passTokens";
import { visitSourceSchema } from "@/lib/pageAnalytics/normalize";
import { recordGroupRegistrationSource } from "@/lib/pageAnalytics/record";
import type { FormOutcome } from "@/lib/formAnalytics/normalize";
import { groupFormOutcome, recordGroupFormOutcome } from "@/lib/formAnalytics/record";

/*
 * Public event-group actions (docs/EVENT_GROUPS.md). Booking and lost-pass
 * requests are anonymous and rate limited per client IP and per email (the
 * `rsvpIp`/`rsvpEmail` limits, as the event sign-up form). Lost-pass
 * requests, and a repeat registration that re-sends the manage link, email a
 * capability, so they also use the `passManageLinkEmail` limit (strict per
 * email) and `passManageLinkIp` (generous per venue network), never the
 * account password-reset budget. Bookings, and events added from a manage
 * link, are also limited per address by the registrations they create
 * (`groupBookingPlacesIp`), not only per request. Manage actions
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

export async function bookGroupPassesAction(rawInput: unknown): Promise<PassResult<BookingOutcome>> {
  // Page visits and registration form use (docs/EVENT_GROUPS.md): the
  // optional `visit` is how this tab's visit to the group page began, and
  // `funnel: true` marks a request sent from the tracked group form. Both are
  // taken off before anything else reads the request (the rate limits and the
  // strict booking schema), and a malformed one is ignored, so counting never
  // blocks or changes a booking.
  const { visit: rawVisit, funnel: rawFunnel, ...input } = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : { visit: undefined, funnel: undefined };
  const target = slugs.safeParse(input);
  // Without a group address there is nothing to count against.
  if (!target.success) return { ok: false, error: "Invalid registration." };
  const { orgSlug, groupSlug } = target.data;
  // How a tracked request ended is counted after the answer is sent, once
  // per request (lib/formAnalytics/record.ts). Best effort: the counting runs in after().
  const countOutcome = async (how: FormOutcome | (() => FormOutcome), skip?: () => Promise<boolean>) => {
    if (rawFunnel !== true) return;
    try {
      const requestHeaders = await headers();
      after(() => recordGroupFormOutcome({ orgSlug, groupSlug }, how, requestHeaders, undefined, { skip }));
    } catch {
      // Counting never changes the answer.
    }
  };
  // Owners and admins (who may also preview an unpublished group) are never counted.
  const isOrganiser = async () => canPreview((await auth())?.user?.id ?? null, orgSlug);
  const email = typeof (input as { contactEmail?: unknown }).contactEmail === "string" ? (input as { contactEmail: string }).contactEmail : undefined;
  // The daily cap per address on guest sign-ups has its own message.
  // Each person in the booking (the parent and each child) counts against the registration limits.
  const limited = await isRegistrationRateLimited(email, requestedPeople(input));
  if (limited) {
    // Counted only for a group already in the cache, and the organiser check
    // runs only then, so a refused flood never reaches the database.
    await countOutcome("refusedLimited", isOrganiser);
    return { ok: false, error: limited === REGISTRATION_DAILY_LIMIT_MESSAGE ? limited : TOO_MANY };
  }
  if (await isGroupBookingRateLimited(Math.min(MAX_REGISTRATIONS_PER_BOOKING, requestedRegistrations(input)))) {
    await countOutcome("refusedLimited", isOrganiser);
    return { ok: false, error: TOO_MANY };
  }
  const session = await auth();
  const userId = session?.user?.id ?? null;
  const preview = await canPreview(userId, orgSlug);
  const result = await bookGroupPasses(input, {
    userId,
    preview,
    // Re-sending the manage link to an email that already has a booking uses
    // the same manage-link limits as lost-pass requests.
    allowManageLinkEmail: async (contactEmail) => !(await isPassManageLinkRateLimited(contactEmail)),
  });
  if (result.ok) revalidatePath(groupPagePath(orgSlug, groupSlug));
  // A new booking emails its passes to the contact address: count it per
  // mailbox. A repeat for an address that already has a booking draws on the
  // manage-link limits instead.
  if (result.ok && result.data.kind === "created") await recordGuestConfirmation(email);
  // A new booking is "registered", "you already have a booking" is counted
  // apart as "existing", and a refusal by its reason.
  if (!preview) await countOutcome(() => groupFormOutcome(result));
  // Credit a booking that was actually created (not "you already have a
  // booking"), once per booking, after the answer is sent. Best effort.
  const visit = rawVisit === undefined ? null : visitSourceSchema.safeParse(rawVisit);
  if (result.ok && result.data.kind === "created" && visit?.success) {
    const requestHeaders = await headers();
    after(() => recordGroupRegistrationSource({ orgSlug, groupSlug }, visit.data, requestHeaders));
  }
  return result;
}

/** The people a booking request names (the parent and their children), from its untrusted shape: 1 to 11. */
function requestedPeople(input: unknown): number {
  const people = (input as { people?: unknown })?.people;
  return Array.isArray(people) ? Math.max(1, Math.min(11, people.length)) : 1;
}

/** The registrations a booking request asks for, from its untrusted shape (at least 1). */
function requestedRegistrations(input: unknown): number {
  const people = (input as { people?: unknown })?.people;
  if (!Array.isArray(people)) return 1;
  const shaped = people.map((person) => ({ eventIds: Array.isArray((person as { eventIds?: unknown })?.eventIds) ? ((person as { eventIds: unknown[] }).eventIds.filter((id) => typeof id === "string") as string[]) : [] }));
  return Math.max(1, registrationsInBooking(shaped));
}

export async function lostPassAction(input: unknown): Promise<PassResult<{ message: string }>> {
  const email = typeof (input as { email?: unknown })?.email === "string" ? (input as { email: string }).email : undefined;
  // A limited request gets "try again" (not the usual reply), so the form never claims a link was sent.
  if (await isPassManageLinkRateLimited(email)) return { ok: false, error: "Too many requests for a new link. Please try again later." };
  return requestLostPass(input);
}

const manageTarget = z.object({ token: z.string().min(1).max(128) });

export async function manageAddEventsAction(input: unknown): Promise<PassResult<{ waitlisted: string[] }>> {
  const parsed = manageTarget.passthrough().safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isRegistrationRateLimited(parsed.data.token)) return { ok: false, error: TOO_MANY };
  // Registrations added from a manage link use the same per-address budget as bookings.
  const eventCount = Array.isArray(parsed.data.eventIds) ? new Set((parsed.data.eventIds as unknown[]).filter((id) => typeof id === "string")).size : 1;
  if (await isGroupBookingRateLimited(Math.max(1, Math.min(MAX_EVENTS_PER_PERSON, eventCount)))) return { ok: false, error: TOO_MANY };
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
  if (await isRegistrationRateLimited(parsed.data.token)) return { ok: false, error: TOO_MANY };
  const { token, ...rest } = parsed.data;
  const result = await cancelManyWithManageToken(token, rest);
  if (result.ok) revalidatePath("/pass", "layout");
  return result;
}
