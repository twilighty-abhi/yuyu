import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { decryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { readFcmServiceAccountBundle, type FcmIdentity } from "@/lib/push/fcm";
import type { ApnsIdentity } from "@/lib/push/apns";
import type { AppPushPlatform } from "@/lib/push/appDevice";

/*
 * Instance settings of the app push channels (Super admin → Settings → Push
 * notifications, docs/PUSH_NOTIFICATIONS.md, part 2), and which channels are
 * on. Read without a cache, like the other instance settings, so every
 * replica applies a change at once. Secrets (the FCM service account and the
 * APNs signing key) are AES-GCM ciphertext with a purpose prefix inside;
 * they are decrypted only to send and never returned.
 */

export const FCM_SERVICE_ACCOUNT_PURPOSE = "push-fcm-service-account:v1:";
export const APNS_PRIVATE_KEY_PURPOSE = "push-apns-signing-key:v1:";

export type PushPlatform = "web" | AppPushPlatform;

type SettingsClient = Pick<Prisma.TransactionClient, "instanceSetting">;

const channelSelect = {
  webPushEnabled: true,
  webPushPublicKey: true,
  webPushPrivateKeyEncrypted: true,
  fcmEnabled: true,
  fcmProjectId: true,
  fcmServiceAccountEncrypted: true,
  apnsEnabled: true,
  apnsTeamId: true,
  apnsKeyId: true,
  apnsBundleId: true,
  apnsPrivateKeyEncrypted: true,
} as const;

type ChannelRow = Prisma.InstanceSettingGetPayload<{ select: typeof channelSelect }>;

function fcmConfigured(row: Pick<ChannelRow, "fcmProjectId" | "fcmServiceAccountEncrypted">) {
  return Boolean(row.fcmProjectId && row.fcmServiceAccountEncrypted);
}

function apnsConfigured(row: Pick<ChannelRow, "apnsTeamId" | "apnsKeyId" | "apnsBundleId" | "apnsPrivateKeyEncrypted">) {
  return Boolean(row.apnsTeamId && row.apnsKeyId && row.apnsBundleId && row.apnsPrivateKeyEncrypted);
}

export function platformsOf(row: ChannelRow | null): PushPlatform[] {
  if (!row) return [];
  const platforms: PushPlatform[] = [];
  if (row.webPushEnabled && row.webPushPublicKey && row.webPushPrivateKeyEncrypted) platforms.push("web");
  if (row.fcmEnabled && fcmConfigured(row)) platforms.push("android");
  if (row.apnsEnabled && apnsConfigured(row)) platforms.push("ios");
  return platforms;
}

/**
 * The channels that are on and set up. Pass the caller's transaction client
 * when inside one (lib/push/queue.ts), so the read does not take a second
 * pool connection while the transaction holds its own.
 */
export async function enabledPushPlatforms(client: SettingsClient = prisma): Promise<PushPlatform[]> {
  return platformsOf(await client.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: channelSelect }));
}

/** Push is on when any channel is: notices are queued and organisers see Send push. */
export async function isPushEnabled(client: SettingsClient = prisma): Promise<boolean> {
  return (await enabledPushPlatforms(client)).length > 0;
}

function readFcm(row: { fcmProjectId: string | null; fcmServiceAccountEncrypted: string | null }): FcmIdentity | null {
  if (!row.fcmProjectId || !row.fcmServiceAccountEncrypted) return null;
  try {
    const value = decryptInstanceConfigSecret(row.fcmServiceAccountEncrypted, "fcmServiceAccount");
    if (!value.startsWith(FCM_SERVICE_ACCOUNT_PURPOSE)) return null;
    const bundle = readFcmServiceAccountBundle(value.slice(FCM_SERVICE_ACCOUNT_PURPOSE.length));
    return bundle ? { projectId: row.fcmProjectId, ...bundle } : null;
  } catch {
    return null;
  }
}

function readApns(row: { apnsTeamId: string | null; apnsKeyId: string | null; apnsBundleId: string | null; apnsPrivateKeyEncrypted: string | null; apnsSandbox: boolean }): ApnsIdentity | null {
  if (!row.apnsTeamId || !row.apnsKeyId || !row.apnsBundleId || !row.apnsPrivateKeyEncrypted) return null;
  try {
    const value = decryptInstanceConfigSecret(row.apnsPrivateKeyEncrypted, "apnsPrivateKey");
    if (!value.startsWith(APNS_PRIVATE_KEY_PURPOSE)) return null;
    return { teamId: row.apnsTeamId, keyId: row.apnsKeyId, bundleId: row.apnsBundleId, privateKey: value.slice(APNS_PRIVATE_KEY_PURPOSE.length), sandbox: row.apnsSandbox };
  } catch {
    return null;
  }
}

export type AppPushStatus = {
  android: { enabled: boolean; configured: boolean; projectId: string | null; unreadable: boolean };
  ios: { enabled: boolean; configured: boolean; teamId: string | null; keyId: string | null; bundleId: string | null; sandbox: boolean; unreadable: boolean };
};

/** For the super-admin form: identifiers only, never a key or the service account. */
export async function getAppPushStatus(): Promise<AppPushStatus> {
  const row = await prisma.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: { fcmEnabled: true, fcmProjectId: true, fcmServiceAccountEncrypted: true, apnsEnabled: true, apnsTeamId: true, apnsKeyId: true, apnsBundleId: true, apnsPrivateKeyEncrypted: true, apnsSandbox: true },
  });
  const android = Boolean(row && fcmConfigured(row));
  const ios = Boolean(row && apnsConfigured(row));
  return {
    android: { enabled: row?.fcmEnabled ?? false, configured: android, projectId: row?.fcmProjectId ?? null, unreadable: android && !readFcm(row!) },
    ios: {
      enabled: row?.apnsEnabled ?? false,
      configured: ios,
      teamId: row?.apnsTeamId ?? null,
      keyId: row?.apnsKeyId ?? null,
      bundleId: row?.apnsBundleId ?? null,
      sandbox: row?.apnsSandbox ?? false,
      unreadable: ios && !readApns(row!),
    },
  };
}

/** What the worker sends Android notifications with, or null when the channel is off or its credentials are unreadable. */
export async function loadFcmIdentity(): Promise<FcmIdentity | null> {
  const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { fcmEnabled: true, fcmProjectId: true, fcmServiceAccountEncrypted: true } });
  return row?.fcmEnabled ? readFcm(row) : null;
}

/** What the worker sends iOS notifications with, or null when the channel is off or its key is unreadable. */
export async function loadApnsIdentity(): Promise<ApnsIdentity | null> {
  const row = await prisma.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: { apnsEnabled: true, apnsTeamId: true, apnsKeyId: true, apnsBundleId: true, apnsPrivateKeyEncrypted: true, apnsSandbox: true },
  });
  return row?.apnsEnabled ? readApns(row) : null;
}
