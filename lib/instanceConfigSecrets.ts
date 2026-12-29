import "server-only";

import crypto from "crypto";
import { formatGcmValue, gcmDecrypt, gcmEncrypt, parseGcmValue } from "@/lib/aesGcm";

/**
 * A saved secret that cannot be decrypted with the current key. The name and
 * code survive describeOperationalError, so outbox lastError and operator UIs
 * show this cause rather than a generic crypto failure.
 */
export class InstanceSecretUnreadableError extends Error {
  override name = "InstanceSecretUnreadableError";
  code = "ESECRETUNREADABLE";

  constructor() {
    super("A setting saved in Super admin → Settings cannot be decrypted with this MFA_ENCRYPTION_KEY (it differs between replicas or was rotated); restore the key or re-enter the secret.");
  }
}

function encryptionKey() {
  const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    throw new Error("MFA_ENCRYPTION_KEY must be valid base64 for a 32-byte key.");
  }
  // A domain-separated subkey prevents configuration ciphertext from being
  // interchangeable with MFA seed ciphertext.
  return Buffer.from(crypto.hkdfSync("sha256", key, Buffer.alloc(0), "yuyu-instance-service-settings-v1", 32));
}

/**
 * What an instance secret is, written into its associated data: a value
 * encrypted for one column does not decrypt as another (an SMTP password
 * moved into the alert webhook URL column, say). The singleton settings row
 * needs no row id; a per-row value names its row (the provider of an email
 * provider webhook).
 */
export type InstanceSecretPurpose =
  | "smtpPassword"
  | "googleClientSecret"
  | "opsWebhookUrl"
  | "bounceImapPassword"
  | "appleWalletKeys"
  | "googleWalletKey"
  | "webPushPrivateKey"
  | "fcmServiceAccount"
  | "apnsPrivateKey"
  | "notionClientSecret"
  | `emailProviderWebhookSecret:${string}`;

function associatedData(purpose: InstanceSecretPurpose) {
  return `yuyu-instance-secret:v2:${purpose}`;
}

/**
 * Encrypts a setting for one purpose: "v2", AES-256-GCM under the instance
 * subkey with the purpose as associated data. Every save writes this form,
 * so a setting saved before purposes existed ("v1") is upgraded the next
 * time it is saved; nothing is rewritten on read, because the previous
 * release cannot read "v2" (see docs/PRODUCTION_RELEASE.md, rollback).
 */
export function encryptInstanceConfigSecret(value: string, purpose: InstanceSecretPurpose) {
  return formatGcmValue("v2", gcmEncrypt(encryptionKey(), value, associatedData(purpose)));
}

/**
 * Encrypts a per-row value that carries its own purpose prefix inside the
 * plaintext (push subscriptions and device tokens, Apple pass push tokens):
 * "v1", without associated data. These rows are written all the time,
 * also while an older release still runs beside this one during an
 * upgrade, and an older worker that cannot read a value deletes the device
 * as gone; their plaintext prefix already keeps them out of other columns.
 */
export function encryptPrefixedInstanceValue(prefixedValue: string) {
  return formatGcmValue("v1", gcmEncrypt(encryptionKey(), prefixedValue));
}

/**
 * Plaintext prefixes of the per-row values still written as "v1"
 * (encryptPrefixedInstanceValue). Such a value is never a setting, so a
 * "v1" ciphertext read for a purpose that turns out to hold one was moved
 * there from a push or pass token row.
 */
const PER_ROW_VALUE_PREFIXES = ["push-web-subscription:", "push-app-token:", "wallet-apns-push-token:"];

/**
 * Reads "v2" values with the purpose they were written for (another purpose,
 * or none, fails) and "v1" values from before purposes existed, which are
 * not bound to a column; read for a purpose, a "v1" value that is a push or
 * pass token is refused. Throws InstanceSecretUnreadableError for anything
 * that does not decrypt.
 */
export function decryptInstanceConfigSecret(value: string, purpose?: InstanceSecretPurpose) {
  const parsed = parseGcmValue(value);
  if (!parsed || (parsed.version !== "v1" && parsed.version !== "v2")) throw new InstanceSecretUnreadableError();
  if (parsed.version === "v2" && !purpose) throw new InstanceSecretUnreadableError();
  // A missing or malformed key is a configuration error and keeps its own message.
  const key = encryptionKey();
  let plain: string;
  try {
    plain = gcmDecrypt(key, parsed.parts, parsed.version === "v2" ? associatedData(purpose!) : undefined).toString("utf8");
  } catch {
    throw new InstanceSecretUnreadableError();
  }
  if (purpose && parsed.version === "v1" && PER_ROW_VALUE_PREFIXES.some((prefix) => plain.startsWith(prefix))) throw new InstanceSecretUnreadableError();
  return plain;
}
