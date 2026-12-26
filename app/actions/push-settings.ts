"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { generateWebPushKeyPair, removeWebPushKeyPair, setWebPushEnabled, setWebPushSubject } from "@/lib/core/pushSettings";
import type { ActionResult } from "./org";

/*
 * Super admin → Settings → Push notifications (docs/PUSH_NOTIFICATIONS.md).
 * The VAPID private key is generated and encrypted in lib/core/pushSettings.ts
 * and never reaches the browser, a log or the audit log.
 */

const TOO_MANY = "Too many requests. Try again shortly.";
const enabledSchema = z.object({ enabled: z.boolean() }).strict();
const subjectSchema = z.object({ subject: z.string().max(300) }).strict();

async function audit(actorUserId: string, metadata: Record<string, string | number | boolean | null>) {
  await recordAuditEvent({ action: "WEB_PUSH_SETTINGS_UPDATED", actorUserId, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID, metadata });
}

export async function generateWebPushKeysAction(): Promise<ActionResult<{ publicKey: string; removedDevices: number }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const result = await generateWebPushKeyPair();
  await audit(session.user.id, { change: "keys_generated", removedDevices: result.removedDevices });
  revalidatePath("/super-admin/settings");
  return { ok: true, data: result };
}

export async function removeWebPushKeysAction(): Promise<ActionResult<{ removedDevices: number }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const result = await removeWebPushKeyPair();
  await audit(session.user.id, { change: "keys_removed", removedDevices: result.removedDevices });
  revalidatePath("/super-admin/settings");
  return { ok: true, data: result };
}

export async function setWebPushEnabledAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = enabledSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const result = await setWebPushEnabled(parsed.data.enabled);
  if (!result.ok) return result;
  await audit(session.user.id, { change: parsed.data.enabled ? "enabled" : "disabled" });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}

export async function setWebPushSubjectAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = subjectSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid contact." };
  const result = await setWebPushSubject(parsed.data.subject);
  if (!result.ok) return result;
  await audit(session.user.id, { change: "contact", contactSet: result.subject !== null });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}
