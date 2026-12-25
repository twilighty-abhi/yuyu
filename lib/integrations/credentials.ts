import "server-only";

import crypto from "node:crypto";
import { z } from "@/lib/zod";

/*
 * Provider credentials of an integration connection (docs/INTEGRATIONS.md,
 * "Credentials"). Write-only: encrypted with AES-256-GCM under a key derived
 * from MFA_ENCRYPTION_KEY with its own HKDF label, and bound to the
 * organisation as associated data, so a ciphertext copied to another
 * organisation's row does not decrypt. Never sent to the browser, logged,
 * audited, put in an error or a webhook.
 */

export const integrationCredentialsSchema = z
  .object({
    accessToken: z.string().min(1).max(8192),
    refreshToken: z.string().min(1).max(8192).optional(),
    /** ISO 8601; when the access token stops working. */
    expiresAt: z.string().datetime().optional(),
    /** Provider-specific non-token values an adapter needs again (a workspace id, for example). */
    extra: z.record(z.string().max(64), z.string().max(2048)).optional(),
  })
  .strict();

export type IntegrationCredentials = z.infer<typeof integrationCredentialsSchema>;

/** Stored credentials the current MFA_ENCRYPTION_KEY cannot read: the connection must be made again. */
export class IntegrationCredentialsUnreadableError extends Error {
  override name = "IntegrationCredentialsUnreadableError";
  constructor() {
    super("The integration credentials cannot be read with this MFA_ENCRYPTION_KEY; connect the account again.");
  }
}

function encryptionKey() {
  const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    throw new Error("MFA_ENCRYPTION_KEY must be valid base64 for a 32-byte key.");
  }
  // Its own label: integration ciphertext is never interchangeable with MFA
  // seeds, webhook secrets or instance settings secrets.
  return Buffer.from(crypto.hkdfSync("sha256", key, Buffer.alloc(0), "yuyu-org-integration-credentials-v1", 32));
}

function associatedData(organisationId: string) {
  return Buffer.from(`organisation:${organisationId}`, "utf8");
}

export function encryptIntegrationCredentials(organisationId: string, credentials: IntegrationCredentials) {
  const parsed = integrationCredentialsSchema.parse(credentials);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(associatedData(organisationId));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(parsed), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

export function decryptIntegrationCredentials(organisationId: string, value: string): IntegrationCredentials {
  const [version, iv, tag, encrypted, ...rest] = value.split(".");
  if (version !== "v1" || !iv || !tag || !encrypted || rest.length > 0) throw new IntegrationCredentialsUnreadableError();
  const key = encryptionKey();
  let plain: string;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAAD(associatedData(organisationId));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    plain = Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new IntegrationCredentialsUnreadableError();
  }
  try {
    return integrationCredentialsSchema.parse(JSON.parse(plain));
  } catch {
    throw new IntegrationCredentialsUnreadableError();
  }
}

/** When the stored access token expires, for the non-secret column. */
export function credentialsExpiry(credentials: IntegrationCredentials): Date | null {
  return credentials.expiresAt ? new Date(credentials.expiresAt) : null;
}
