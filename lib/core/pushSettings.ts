import "server-only";

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { isVapidSubject, vapidPrivateKeyPlaintext } from "@/lib/push/settings";
import { generateVapidKeys } from "@/lib/push/webPushCrypto";
import { parseFcmServiceAccount } from "@/lib/push/fcm";
import { parseApnsIdentifiers, parseApnsPrivateKey } from "@/lib/push/apns";
import { APNS_PRIVATE_KEY_PURPOSE, FCM_SERVICE_ACCOUNT_PURPOSE } from "@/lib/push/appSettings";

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
  const data = { webPushPublicKey: keys.publicKey, webPushPrivateKeyEncrypted: encryptInstanceConfigSecret(vapidPrivateKeyPlaintext(keys.privateKey), "webPushPrivateKey") };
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

/* ---------- App channels (part 2): Android through FCM, iOS through APNs ---------- */

/*
 * The app channels' credentials are write-only: saved encrypted, never
 * returned, logged or audited; results carry only what the audit row may
 * hold (identifiers and counts). A device token belongs to one Firebase
 * project, or to one bundle id and APNs environment, so saving a different
 * project, bundle id or environment deletes that platform's devices (the
 * apps register again the next time they open), and so does removing the
 * credentials. A new service account or signing key for the same project or
 * app keeps them.
 */

type SettingsResult<T> = ({ ok: true } & T) | { ok: false; error: string };

export async function saveFcmSettings(input: { serviceAccountJson: string }): Promise<SettingsResult<{ projectId: string; removedDevices: number }>> {
  const parsed = parseFcmServiceAccount(input.serviceAccountJson);
  if (!parsed.ok) return parsed;
  const { projectId, clientEmail, privateKey } = parsed.value;
  const data = {
    fcmProjectId: projectId,
    fcmServiceAccountEncrypted: encryptInstanceConfigSecret(`${FCM_SERVICE_ACCOUNT_PURPOSE}${JSON.stringify({ clientEmail, privateKey })}`, "fcmServiceAccount"),
  };
  const removedDevices = await prisma.$transaction(async (tx) => {
    const current = await tx.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { fcmProjectId: true } });
    await tx.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data });
    if (!current?.fcmProjectId || current.fcmProjectId === projectId) return 0;
    return (await tx.pushSubscription.deleteMany({ where: { platform: "android" } })).count;
  });
  return { ok: true, projectId, removedDevices };
}

export async function removeFcmSettings(): Promise<{ removedDevices: number }> {
  const [, removed] = await prisma.$transaction([
    prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { fcmEnabled: false, fcmProjectId: null, fcmServiceAccountEncrypted: null } }),
    prisma.pushSubscription.deleteMany({ where: { platform: "android" } }),
  ]);
  return { removedDevices: removed.count };
}

/** Turning it on needs a saved service account. Turning it off keeps devices, so turning it on again resumes. */
export async function setFcmEnabled(enabled: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  if (enabled) {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { fcmProjectId: true, fcmServiceAccountEncrypted: true } });
    if (!row?.fcmProjectId || !row.fcmServiceAccountEncrypted) return { ok: false, error: "Save the Firebase service account first." };
  }
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, fcmEnabled: enabled }, update: { fcmEnabled: enabled } });
  return { ok: true };
}

/**
 * Saves the APNs identifiers and, when given, a new signing key. A blank key
 * keeps the saved one, but only while the Team ID and Key ID stay the same
 * (the key belongs to them); the first save needs one.
 */
export async function saveApnsSettings(input: { teamId: string; keyId: string; bundleId: string; privateKeyPem?: string; sandbox: boolean }): Promise<SettingsResult<{ bundleId: string; sandbox: boolean; keyReplaced: boolean; removedDevices: number }>> {
  const identifiers = parseApnsIdentifiers(input);
  if (!identifiers.ok) return identifiers;
  const pem = input.privateKeyPem?.trim() ?? "";
  let encryptedKey: string | null = null;
  if (pem) {
    const key = parseApnsPrivateKey(pem);
    if (!key.ok) return key;
    encryptedKey = encryptInstanceConfigSecret(`${APNS_PRIVATE_KEY_PURPOSE}${key.value}`, "apnsPrivateKey");
  }
  const { teamId, keyId, bundleId } = identifiers.value;
  return prisma.$transaction(async (tx) => {
    const current = await tx.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { apnsTeamId: true, apnsKeyId: true, apnsBundleId: true, apnsSandbox: true, apnsPrivateKeyEncrypted: true } });
    if (!encryptedKey && !current?.apnsPrivateKeyEncrypted) return { ok: false as const, error: "Paste the APNs signing key (the .p8 file's contents)." };
    // A signing key belongs to one Key ID and one team: keeping the saved key
    // under a new Key ID or Team ID would sign tokens Apple refuses.
    if (!encryptedKey && (current?.apnsTeamId !== teamId || current?.apnsKeyId !== keyId)) {
      return { ok: false as const, error: "Paste the signing key for this Key ID. A saved key can be kept only while the Team ID and Key ID stay the same." };
    }
    const data = { apnsTeamId: teamId, apnsKeyId: keyId, apnsBundleId: bundleId, apnsSandbox: input.sandbox, ...(encryptedKey ? { apnsPrivateKeyEncrypted: encryptedKey } : {}) };
    await tx.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data });
    const appChanged = Boolean(current?.apnsBundleId) && (current!.apnsBundleId !== bundleId || current!.apnsSandbox !== input.sandbox);
    const removedDevices = appChanged ? (await tx.pushSubscription.deleteMany({ where: { platform: "ios" } })).count : 0;
    return { ok: true as const, bundleId, sandbox: input.sandbox, keyReplaced: Boolean(encryptedKey), removedDevices };
  });
}

export async function removeApnsSettings(): Promise<{ removedDevices: number }> {
  const [, removed] = await prisma.$transaction([
    prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { apnsEnabled: false, apnsTeamId: null, apnsKeyId: null, apnsBundleId: null, apnsPrivateKeyEncrypted: null, apnsSandbox: false } }),
    prisma.pushSubscription.deleteMany({ where: { platform: "ios" } }),
  ]);
  return { removedDevices: removed.count };
}

/** Turning it on needs saved identifiers and a key. Turning it off keeps devices. */
export async function setApnsEnabled(enabled: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  if (enabled) {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { apnsTeamId: true, apnsKeyId: true, apnsBundleId: true, apnsPrivateKeyEncrypted: true } });
    if (!row?.apnsTeamId || !row.apnsKeyId || !row.apnsBundleId || !row.apnsPrivateKeyEncrypted) return { ok: false, error: "Save the APNs key first." };
  }
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, apnsEnabled: enabled }, update: { apnsEnabled: enabled } });
  return { ok: true };
}
