import "server-only";

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { decryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { configuredPublicOrigin } from "@/lib/sameOriginGuard";
import { isVapidKeyPair, type VapidKeys } from "@/lib/push/webPushCrypto";

/*
 * Web push instance settings (Super admin → Settings → Push notifications,
 * docs/PUSH_NOTIFICATIONS.md). Read without a cache, like the other instance
 * settings, so every replica applies a change at once. Off until a super
 * admin generates a key pair and turns it on: until then no page offers
 * notifications, nothing is queued and the worker sends nothing.
 */

const PRIVATE_KEY_PURPOSE = "push-vapid-private-key:v1:";

export function vapidPrivateKeyPlaintext(privateKey: string): string {
  return `${PRIVATE_KEY_PURPOSE}${privateKey}`;
}

/**
 * The VAPID subject: the saved contact, else the instance's public address
 * when it is https: (push services such as Apple's refuse an http: subject).
 * Null means none: the worker sends nothing and the super-admin form asks for
 * a contact.
 */
export function resolveVapidSubject(saved: string | null | undefined): string | null {
  if (saved) return isVapidSubject(saved) ? saved : null;
  const origin = configuredPublicOrigin();
  return origin && isVapidSubject(origin) ? origin : null;
}

/** `mailto:` with an address, or an `https:` URL (RFC 8292 section 2.1). */
export function isVapidSubject(value: string): boolean {
  if (value.length > 254) return false;
  if (/^mailto:[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$/i.test(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

export type WebPushStatus = {
  enabled: boolean;
  /** The public key, when a key pair is saved. Not a secret. */
  publicKey: string | null;
  /** The saved private key cannot be read with this MFA_ENCRYPTION_KEY. */
  keyUnreadable: boolean;
  subject: string | null;
  /** What pushes are signed with when no contact is saved. */
  defaultSubject: string | null;
};

/** A client that can read instance settings: the global one or a transaction. */
type SettingsClient = Pick<Prisma.TransactionClient, "instanceSetting">;

async function readSettings(client: SettingsClient = prisma) {
  return client.instanceSetting.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: { webPushEnabled: true, webPushPublicKey: true, webPushPrivateKeyEncrypted: true, webPushSubject: true },
  });
}

function readKeys(row: { webPushPublicKey: string | null; webPushPrivateKeyEncrypted: string | null }): VapidKeys | null {
  if (!row.webPushPublicKey || !row.webPushPrivateKeyEncrypted) return null;
  try {
    const value = decryptInstanceConfigSecret(row.webPushPrivateKeyEncrypted, "webPushPrivateKey");
    if (!value.startsWith(PRIVATE_KEY_PURPOSE)) return null;
    const keys = { publicKey: row.webPushPublicKey, privateKey: value.slice(PRIVATE_KEY_PURPOSE.length) };
    return isVapidKeyPair(keys) ? keys : null;
  } catch {
    return null;
  }
}

/** For the super-admin form: never the private key. */
export async function getWebPushStatus(): Promise<WebPushStatus> {
  const row = await readSettings();
  const hasKeys = Boolean(row?.webPushPublicKey && row.webPushPrivateKeyEncrypted);
  return {
    enabled: row?.webPushEnabled ?? false,
    publicKey: hasKeys ? row!.webPushPublicKey : null,
    keyUnreadable: hasKeys && !readKeys(row!),
    subject: row?.webPushSubject ?? null,
    defaultSubject: resolveVapidSubject(null),
  };
}

/**
 * The public key pages subscribe with, or null when web push is off or not
 * set up. Pages offer notifications only when this is set.
 */
export async function getWebPushPublicKey(client: SettingsClient = prisma): Promise<string | null> {
  const row = await readSettings(client);
  if (!row?.webPushEnabled || !row.webPushPublicKey || !row.webPushPrivateKeyEncrypted) return null;
  return row.webPushPublicKey;
}

/**
 * Pass the caller's transaction client when inside one (lib/push/queue.ts):
 * reading through the global client there would take a second pool
 * connection while the transaction holds its own (and often an Event row lock).
 */
export async function isWebPushEnabled(client: SettingsClient = prisma): Promise<boolean> {
  return (await getWebPushPublicKey(client)) !== null;
}

export type WebPushSender = { keys: VapidKeys; subject: string };

/** What the worker signs with, or null when push is off, the key is unreadable or there is no subject. */
export async function loadWebPushSender(): Promise<WebPushSender | null> {
  const row = await readSettings();
  if (!row?.webPushEnabled) return null;
  const keys = readKeys(row);
  const subject = resolveVapidSubject(row.webPushSubject);
  if (!keys || !subject) return null;
  return { keys, subject };
}
