"use server";

import { auth } from "@/lib/auth";
import type { ActionResult } from "./org";
import { getRequestOrigin } from "@/lib/publicUrl";
import { createDisplayLinkForUser, revokeDisplayLinkForUser, setNowScreenNoticeForUser } from "@/lib/core/nowScreen";

/*
 * Thin Server Action wrappers for the "Now and next" screen settings
 * (lib/core/nowScreen.ts).
 */

async function currentUserId() {
  const session = await auth();
  return session?.user?.id ?? null;
}

export async function setNowScreenNotice(input: unknown): Promise<ActionResult<{ notice: string }>> {
  return setNowScreenNoticeForUser(await currentUserId(), input);
}

/** A new display link (absolute), shown once; it replaces any earlier link. */
export async function createDisplayLink(input: unknown): Promise<ActionResult<{ url: string; replaced: boolean }>> {
  const result = await createDisplayLinkForUser(await currentUserId(), input);
  if (!result.ok) return result;
  if (!result.data) return { ok: false, error: "Could not create the link. Please try again." };
  return { ok: true, data: { url: `${await getRequestOrigin()}${result.data.path}`, replaced: result.data.replaced } };
}

export async function revokeDisplayLink(input: unknown): Promise<ActionResult> {
  return revokeDisplayLinkForUser(await currentUserId(), input);
}
