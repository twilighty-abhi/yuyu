"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import {
  generateWebPushKeyPair,
  removeApnsSettings,
  removeFcmSettings,
  removeWebPushKeyPair,
  saveApnsSettings,
  saveFcmSettings,
  setApnsEnabled,
  setFcmEnabled,
  setWebPushEnabled,
  setWebPushSubject,
} from "@/lib/core/pushSettings";
import { FCM_SERVICE_ACCOUNT_MAX_LENGTH } from "@/lib/push/fcm";
import { APNS_KEY_MAX_LENGTH } from "@/lib/push/apns";
import type { ActionResult } from "./org";

/*
 * Super admin → Settings → Push notifications (docs/PUSH_NOTIFICATIONS.md).
 * The VAPID private key is generated and encrypted in lib/core/pushSettings.ts
 * and never reaches the browser, a log or the audit log; so are the app
 * channels' FCM service account and APNs signing key (part 2), which are
 * write-only inputs.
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

/* ---------- App channels (part 2) ---------- */

const fcmSchema = z.object({ serviceAccountJson: z.string().max(FCM_SERVICE_ACCOUNT_MAX_LENGTH + 1000) }).strict();
const apnsSchema = z.object({
  teamId: z.string().max(40),
  keyId: z.string().max(40),
  bundleId: z.string().max(200),
  privateKeyPem: z.string().max(APNS_KEY_MAX_LENGTH + 1000).optional(),
  sandbox: z.boolean(),
}).strict();

async function auditApp(actorUserId: string, metadata: Record<string, string | number | boolean | null>) {
  await recordAuditEvent({ action: "APP_PUSH_SETTINGS_UPDATED", actorUserId, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID, metadata });
}

export async function saveFcmSettingsAction(input: unknown): Promise<ActionResult<{ projectId: string; removedDevices: number }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = fcmSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "The service account key file is too long." };
  const result = await saveFcmSettings(parsed.data);
  if (!result.ok) return result;
  await auditApp(session.user.id, { channel: "android", change: "credentials_saved", projectId: result.projectId, removedDevices: result.removedDevices });
  revalidatePath("/super-admin/settings");
  return { ok: true, data: { projectId: result.projectId, removedDevices: result.removedDevices } };
}

export async function removeFcmSettingsAction(): Promise<ActionResult<{ removedDevices: number }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const result = await removeFcmSettings();
  await auditApp(session.user.id, { channel: "android", change: "credentials_removed", removedDevices: result.removedDevices });
  revalidatePath("/super-admin/settings");
  return { ok: true, data: result };
}

export async function setFcmEnabledAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = enabledSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const result = await setFcmEnabled(parsed.data.enabled);
  if (!result.ok) return result;
  await auditApp(session.user.id, { channel: "android", change: parsed.data.enabled ? "enabled" : "disabled" });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}

export async function saveApnsSettingsAction(input: unknown): Promise<ActionResult<{ removedDevices: number }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = apnsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the APNs settings and try again." };
  const result = await saveApnsSettings(parsed.data);
  if (!result.ok) return result;
  await auditApp(session.user.id, { channel: "ios", change: "credentials_saved", bundleId: result.bundleId, sandbox: result.sandbox, keyReplaced: result.keyReplaced, removedDevices: result.removedDevices });
  revalidatePath("/super-admin/settings");
  return { ok: true, data: { removedDevices: result.removedDevices } };
}

export async function removeApnsSettingsAction(): Promise<ActionResult<{ removedDevices: number }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const result = await removeApnsSettings();
  await auditApp(session.user.id, { channel: "ios", change: "credentials_removed", removedDevices: result.removedDevices });
  revalidatePath("/super-admin/settings");
  return { ok: true, data: result };
}

export async function setApnsEnabledAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = enabledSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const result = await setApnsEnabled(parsed.data.enabled);
  if (!result.ok) return result;
  await auditApp(session.user.id, { channel: "ios", change: parsed.data.enabled ? "enabled" : "disabled" });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}
