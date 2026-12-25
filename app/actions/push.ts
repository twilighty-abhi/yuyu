"use server";

import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { isTokenActionRateLimited, isUserRateLimited } from "@/lib/actionRateLimit";
import {
  countEventPushReachForUser,
  findAccountPushDevice,
  removeAccountPushDevice,
  removeTicketPushDevice,
  sendEventPushForUser,
  setAccountPushCategories,
  setTicketPushCategories,
  subscribeAccountPushDevice,
  subscribeTicketPushDevice,
  ticketPushDeviceState,
  type PushDeviceDto,
} from "@/lib/core/push";
import type { PushCategory } from "@/lib/push/categories";
import type { ActionResult } from "./org";

/*
 * Push notifications (docs/PUSH_NOTIFICATIONS.md): thin Server Actions over
 * lib/core/push.ts. Account actions act on the signed-in person's own
 * devices; ticket actions take the ticket link as their only credential and
 * act on that registration's devices. Server Actions keep Next.js's origin
 * check. Nothing here logs or returns an endpoint or a ticket token.
 */

const LIMITED = "Too many requests. Please try again shortly.";
const SIGNED_OUT = "You must be signed in.";

async function signedInUserId() {
  return (await auth())?.user?.id ?? null;
}

async function userAgent() {
  return (await headers()).get("user-agent");
}

function ticketToken(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 200) : "";
}

export async function subscribePushDevice(input: unknown): Promise<ActionResult<{ device: PushDeviceDto }>> {
  const userId = await signedInUserId();
  if (!userId) return { ok: false, error: SIGNED_OUT };
  if (await isUserRateLimited("pushDevice", userId)) return { ok: false, error: LIMITED };
  return subscribeAccountPushDevice(userId, input, { userAgent: await userAgent() });
}

export async function findPushDevice(input: unknown): Promise<ActionResult<{ device: PushDeviceDto | null; refreshed: boolean }>> {
  const userId = await signedInUserId();
  if (!userId) return { ok: false, error: SIGNED_OUT };
  if (await isUserRateLimited("pushDevice", userId)) return { ok: false, error: LIMITED };
  return findAccountPushDevice(userId, input);
}

export async function removePushDevice(input: unknown): Promise<ActionResult<{ removed: number }>> {
  const userId = await signedInUserId();
  if (!userId) return { ok: false, error: SIGNED_OUT };
  if (await isUserRateLimited("pushDevice", userId)) return { ok: false, error: LIMITED };
  return removeAccountPushDevice(userId, input);
}

export async function setPushDeviceCategories(input: unknown): Promise<ActionResult<{ device: PushDeviceDto }>> {
  const userId = await signedInUserId();
  if (!userId) return { ok: false, error: SIGNED_OUT };
  if (await isUserRateLimited("pushDevice", userId)) return { ok: false, error: LIMITED };
  return setAccountPushCategories(userId, input);
}

export async function subscribeTicketPush(token: unknown, input: unknown): Promise<ActionResult<{ mutedCategories: PushCategory[] }>> {
  const value = ticketToken(token);
  if (await isTokenActionRateLimited("pushDevice", "pushDeviceIp", value)) return { ok: false, error: LIMITED };
  return subscribeTicketPushDevice(value, input, { userAgent: await userAgent() });
}

export async function ticketPushState(token: unknown, input: unknown): Promise<ActionResult<{ subscribed: boolean; mutedCategories: PushCategory[] }>> {
  const value = ticketToken(token);
  if (await isTokenActionRateLimited("pushDevice", "pushDeviceIp", value)) return { ok: false, error: LIMITED };
  return ticketPushDeviceState(value, input);
}

export async function setTicketPushDeviceCategories(token: unknown, input: unknown): Promise<ActionResult<{ mutedCategories: PushCategory[] }>> {
  const value = ticketToken(token);
  if (await isTokenActionRateLimited("pushDevice", "pushDeviceIp", value)) return { ok: false, error: LIMITED };
  return setTicketPushCategories(value, input);
}

export async function removeTicketPush(token: unknown, input: unknown): Promise<ActionResult<{ removed: number }>> {
  const value = ticketToken(token);
  if (await isTokenActionRateLimited("pushDevice", "pushDeviceIp", value)) return { ok: false, error: LIMITED };
  return removeTicketPushDevice(value, input);
}

/** "Send push": how many devices the chosen guests have. */
export async function countEventPushReach(input: unknown): Promise<ActionResult<{ devices: number }>> {
  const userId = await signedInUserId();
  if (!userId) return { ok: false, error: SIGNED_OUT };
  if (await isUserRateLimited("pushDevice", userId)) return { ok: false, error: LIMITED };
  return countEventPushReachForUser(userId, input);
}

/** "Send push" to an event's guests (`guests.email`, like broadcasts). */
export async function sendEventPush(input: unknown): Promise<ActionResult<{ devices: number }>> {
  const userId = await signedInUserId();
  if (!userId) return { ok: false, error: SIGNED_OUT };
  if (await isUserRateLimited("eventPush", userId)) return { ok: false, error: "Too many push messages sent recently. Please wait before sending another." };
  return sendEventPushForUser(userId, input);
}
