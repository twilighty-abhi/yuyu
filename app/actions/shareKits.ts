"use server";

import { auth } from "@/lib/auth";
import { updateShareKitSettingsForUser } from "@/lib/core/shareKits";
import type { ActionResult } from "./org";

/** Event page → Share kits: turn kits on or off and choose the background (lib/core/shareKits.ts). */
export async function saveShareKitSettings(input: unknown): Promise<ActionResult> {
  const session = await auth();
  return updateShareKitSettingsForUser(session?.user?.id ?? null, input);
}
