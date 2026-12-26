"use server";

import { z } from "@/lib/zod";
import { revalidatePath } from "next/cache";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { PEM_MAX_LENGTH, SERVICE_ACCOUNT_MAX_LENGTH } from "@/lib/wallet/credentials";
import {
  removeAppleWalletSettings,
  removeGoogleWalletSettings,
  saveAppleWalletSettings,
  saveGoogleWalletSettings,
  setWalletLiveUpdates,
} from "@/lib/core/walletSettings";
import type { ActionResult } from "./org";

/*
 * Super admin → Settings → Wallet passes (docs/WALLET_PASSES.md). The
 * certificates, keys and service account file are write-only: they arrive
 * here, are checked and encrypted in lib/core/walletSettings.ts, and are
 * never returned, logged or put in audit metadata.
 */

const pem = z.string().max(PEM_MAX_LENGTH + 100);
const appleSchema = z.object({
  passTypeId: z.string().trim().max(255),
  teamId: z.string().trim().max(20),
  certificatePem: pem,
  keyPem: pem,
  keyPassphrase: z.string().max(1024).optional(),
  wwdrPem: pem,
}).strict();
const googleSchema = z.object({
  issuerId: z.string().trim().max(40),
  serviceAccountJson: z.string().max(SERVICE_ACCOUNT_MAX_LENGTH + 100).optional(),
}).strict();
const removeSchema = z.object({ provider: z.enum(["apple", "google"]) }).strict();
const liveSchema = z.object({ enabled: z.boolean() }).strict();

const TOO_MANY = "Too many requests. Try again shortly.";

export async function saveAppleWalletSettingsAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = appleSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid Apple Wallet settings." };
  const result = await saveAppleWalletSettings(parsed.data);
  if (!result.ok) return { ok: false, error: result.error };
  await recordAuditEvent({
    action: "WALLET_SETTINGS_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { provider: "apple", passTypeId: result.audit.passTypeId, teamId: result.audit.teamId, certificateExpiresAt: result.audit.expiresAt },
  });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}

export async function saveGoogleWalletSettingsAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = googleSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid Google Wallet settings." };
  const result = await saveGoogleWalletSettings(parsed.data);
  if (!result.ok) return { ok: false, error: result.error };
  await recordAuditEvent({
    action: "WALLET_SETTINGS_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { provider: "google", issuerId: result.audit.issuerId, serviceAccountChanged: result.audit.serviceAccountChanged },
  });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}

export async function removeWalletSettingsAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = removeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (parsed.data.provider === "apple") await removeAppleWalletSettings();
  else await removeGoogleWalletSettings();
  await recordAuditEvent({
    action: "WALLET_SETTINGS_REMOVED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { provider: parsed.data.provider },
  });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}

/** The live-updates switch (docs/WALLET_PASSES.md, "Live updates"). */
export async function setWalletLiveUpdatesAction(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: TOO_MANY };
  const parsed = liveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  await setWalletLiveUpdates(parsed.data.enabled);
  await recordAuditEvent({
    action: "WALLET_LIVE_UPDATES_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { enabled: parsed.data.enabled },
  });
  revalidatePath("/super-admin/settings");
  return { ok: true };
}
