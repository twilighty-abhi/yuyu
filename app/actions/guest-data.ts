"use server";

import crypto from "node:crypto";
import { headers } from "next/headers";
import { after } from "next/server";
import { z } from "@/lib/zod";
import { isTokenActionRateLimited } from "@/lib/actionRateLimit";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { mailboxKey } from "@/lib/mailboxKey";
import { cancelGuestBooking, cancelGuestRegistration, guestDataRequestSchema, removeGuestDetails, requestGuestDataLink } from "@/lib/core/guestData";
import { GUEST_DATA_LINK_INVALID, GUEST_DATA_REQUEST_REPLY } from "@/lib/guestData/rules";
import type { ActionResult } from "./org";

/*
 * Guests' data requests (/my-data; docs/ACCOUNT_DELETION.md#guests-without-an-account).
 * No session: the request form is open to anyone, and the emailed link is
 * the only proof on the linked page. Thin wrappers that rate limit and hand
 * over to lib/core/guestData.ts.
 */

const RATE_LIMITED = "Too many requests. Please try again later.";
const UNAVAILABLE = "This is temporarily unavailable. Please try again.";

function mailboxSubject(email: unknown): string | null {
  if (typeof email !== "string" || !email.trim()) return null;
  return crypto.createHash("sha256").update(mailboxKey(email)).digest("hex").slice(0, 32);
}

/**
 * The /my-data form: one answer for every valid address. Limited per client
 * address and per mailbox before any database work. The answer goes back
 * before the address is looked up: the lookup, the link and its email run
 * after the response, so neither the answer nor its timing (nor a failure)
 * shows whether the address has registrations.
 */
export async function requestGuestDataLinkAction(input: unknown): Promise<ActionResult<{ message: string }>> {
  const ip = getClientIpFromHeaders(await headers());
  const subject = mailboxSubject(input && typeof input === "object" ? (input as { email?: unknown }).email : null);
  const [ipAllowed, mailboxAllowed] = await Promise.all([
    checkRateLimitById("guestDataRequestIp", `ip:${ip}`),
    subject ? checkRateLimitById("guestDataRequestEmail", `mailbox:${subject}`) : Promise.resolve(true),
  ]);
  if (!ipAllowed || !mailboxAllowed) return { ok: false, error: RATE_LIMITED };
  const parsed = guestDataRequestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Enter a valid email address." };
  after(async () => {
    try {
      await requestGuestDataLink(parsed.data);
    } catch (error) {
      // Never the address or the link: only that a request failed.
      console.error("[guest-data] link request failed", error instanceof Error ? error.name : "unknown");
    }
  });
  return { ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } };
}

const linkedSchema = z.object({ token: z.string().max(64) }).passthrough();

/** Splits `{ token, ...rest }`, rate limits per link and per client address, and runs `run` with the rest. */
async function withLink<T>(input: unknown, run: (token: string, rest: Record<string, unknown>) => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  const parsed = linkedSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: GUEST_DATA_LINK_INVALID };
  const { token, ...rest } = parsed.data;
  if (await isTokenActionRateLimited("guestDataAction", "guestDataActionIp", token)) return { ok: false, error: RATE_LIMITED };
  try {
    return await run(token, rest);
  } catch {
    return { ok: false, error: UNAVAILABLE };
  }
}

/** Cancel one upcoming registration: `{ token, rsvpId }`. */
export async function cancelGuestRegistrationAction(input: unknown): Promise<ActionResult<{ cancelled: true; children?: number }>> {
  return withLink(input, (token, rest) => cancelGuestRegistration(token, rest));
}

/** Cancel a whole event-group booking while the group runs: `{ token, bookingId }`. */
export async function cancelGuestBookingAction(input: unknown): Promise<ActionResult<{ cancelled: number; kept: string[] }>> {
  return withLink(input, (token, rest) => cancelGuestBooking(token, rest));
}

/** Remove details from ended registrations and bookings: `{ token, rsvpIds?, bookingIds? }`. */
export async function removeGuestDetailsAction(input: unknown): Promise<ActionResult<{ registrations: number; bookings: number }>> {
  return withLink(input, (token, rest) => removeGuestDetails(token, rest));
}
