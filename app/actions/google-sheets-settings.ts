"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { setGoogleSheetsSyncEnabled } from "@/lib/core/googleSheetsSettings";
import type { ActionResult } from "./org";

const schema = z.object({ enabled: z.boolean() }).strict();

/** Super admin → Settings → "Google Sheets sync" (docs/INTEGRATIONS.md, "Google Sheets"). */
export async function setGoogleSheetsSyncEnabledAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid Google Sheets sync setting." };
  await setGoogleSheetsSyncEnabled(session.user.id, parsed.data.enabled);
  revalidatePath("/super-admin/settings");
  return { ok: true };
}
