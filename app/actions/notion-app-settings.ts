"use server";

import { z } from "@/lib/zod";
import { revalidatePath } from "next/cache";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { NOTION_APP_INPUT_MAX, removeNotionAppSettings, saveNotionAppSettings } from "@/lib/core/notionAppSettings";
import type { ActionResult } from "./org";

/*
 * Super admin → Settings → Notion app (docs/INTEGRATIONS.md, "Notion"). The
 * client secret is write-only: it arrives here, is encrypted in
 * lib/core/notionAppSettings.ts, and is never returned, logged or audited.
 */

const saveSchema = z.object({ clientId: z.string().max(NOTION_APP_INPUT_MAX), clientSecret: z.string().max(NOTION_APP_INPUT_MAX).optional() }).strict();

const TOO_MANY = "Too many requests. Try again shortly.";

export async function saveNotionAppSettingsAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = saveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid Notion app settings." };
  const result = await saveNotionAppSettings(parsed.data);
  if (!result.ok) return { ok: false, error: result.error };
  await recordAuditEvent({
    action: "NOTION_APP_SETTINGS_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { clientId: result.audit.clientId, secretChanged: result.audit.secretChanged },
  });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}

export async function removeNotionAppSettingsAction(): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  await removeNotionAppSettings();
  await recordAuditEvent({ action: "NOTION_APP_SETTINGS_REMOVED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID, metadata: {} });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}
