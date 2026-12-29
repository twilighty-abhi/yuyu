import "server-only";

import crypto from "node:crypto";
import { formatGcmValue, gcmDecrypt, gcmEncrypt, parseGcmValue } from "@/lib/aesGcm";

/** A stored signing secret that the current MFA_ENCRYPTION_KEY cannot decrypt. */
export class WebhookSecretUnreadableError extends Error {
  override name = "WebhookSecretUnreadableError";
  code = "ESECRETUNREADABLE";

  constructor() {
    super("The webhook signing secret cannot be decrypted with this MFA_ENCRYPTION_KEY; rotate the endpoint secret.");
  }
}

function encryptionKey() {
  const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    throw new Error("MFA_ENCRYPTION_KEY must be valid base64 for a 32-byte key.");
  }
  // Its own HKDF label keeps webhook-secret ciphertext from being
  // interchangeable with MFA seeds or instance settings secrets.
  return Buffer.from(crypto.hkdfSync("sha256", key, Buffer.alloc(0), "yuyu-org-webhook-signing-secret-v1", 32));
}

export function encryptWebhookSecret(value: string) {
  return formatGcmValue("v1", gcmEncrypt(encryptionKey(), value));
}

export function decryptWebhookSecret(value: string) {
  const sealed = parseGcmValue(value);
  if (!sealed || sealed.version !== "v1") throw new WebhookSecretUnreadableError();
  const key = encryptionKey();
  try {
    return gcmDecrypt(key, sealed.parts).toString("utf8");
  } catch {
    throw new WebhookSecretUnreadableError();
  }
}
