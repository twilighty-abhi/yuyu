import "server-only";

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { isVapidSubject, vapidPrivateKeyPlaintext } from "@/lib/push/settings";
import { generateVapidKeys } from "@/lib/push/webPushCrypto";

/*
 * Super admin → Settings → Push notifications (docs/PUSH_NOTIFICATIONS.md).
 * The caller (app/actions/push-settings.ts) has checked super-admin MFA and
 * the rate limit. The VAPID private key is generated here, encrypted before
 * it is written and never returned, logged or audited; results carry only
 * what the audit row may hold.
 *
 * Browsers subscribe with the public key, so a subscription works only with
 * the key pair it was made with: replacing or removing the keys deletes
 * every browser subscription at once (people turn notifications on again).
 */

export async function generateWebPushKeyPair(): Promise<{ publicKey: string; removedDevices: number }> {
  const keys = generateVapidKeys();
  const data = { webPushPublicKey: keys.publicKey, webPushPrivateKeyEncrypted: encryptInstanceConfigSecret(vapidPrivateKeyPlaintext(keys.privateKey)) };
  const [, removed] = await prisma.$transaction([
    prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data }),
    prisma.pushSubscription.deleteMany({ where: { platform: "web" } }),
  ]);
  return { publicKey: keys.publicKey, removedDevices: removed.count };
}

export async function removeWebPushKeyPair(): Promise<{ removedDevices: number }> {
  const [, removed] = await prisma.$transaction([
    prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { webPushEnabled: false, webPushPublicKey: null, webPushPrivateKeyEncrypted: null } }),
    prisma.pushSubscription.deleteMany({ where: { platform: "web" } }),
  ]);
  return { removedDevices: removed.count };
}

/** Turning it on needs a key pair. Turning it off keeps devices, so turning it on again resumes. */
export async function setWebPushEnabled(enabled: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  if (enabled) {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { webPushPublicKey: true, webPushPrivateKeyEncrypted: true } });
    if (!row?.webPushPublicKey || !row.webPushPrivateKeyEncrypted) return { ok: false, error: "Generate a key pair first." };
  }
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, webPushEnabled: enabled }, update: { webPushEnabled: enabled } });
  return { ok: true };
}

/** The VAPID contact; blank uses the instance's public address. */
export async function setWebPushSubject(subject: string): Promise<{ ok: true; subject: string | null } | { ok: false; error: string }> {
  const value = subject.trim();
  if (value && !isVapidSubject(value)) return { ok: false, error: "Enter a mailto: address or an https:// link." };
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, webPushSubject: value || null }, update: { webPushSubject: value || null } });
  return { ok: true, subject: value || null };
}
