import crypto from "node:crypto";

/*
 * AES-256-GCM with the parameters pinned (docs/SECURITY.md, "Encryption at
 * rest"). Node accepts GCM tags from 4 to 16 bytes unless told otherwise, so
 * a value whose tag was cut short would be checked against fewer bits.
 * Every cipher and decipher here is created with `authTagLength: 16`, and a
 * stored tag or IV of any other length is refused before decrypting.
 *
 * Associated data, when given, is authenticated but not stored: decrypting
 * with different associated data fails, which binds a ciphertext to the
 * column or row it was written for.
 */

export const GCM_IV_BYTES = 12;
export const GCM_TAG_BYTES = 16;

export type GcmParts = { iv: Buffer; tag: Buffer; ciphertext: Buffer };

export function gcmEncrypt(key: Buffer, plaintext: Buffer | string, associatedData?: Buffer | string): GcmParts {
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_TAG_BYTES });
  if (associatedData !== undefined) cipher.setAAD(typeof associatedData === "string" ? Buffer.from(associatedData, "utf8") : associatedData);
  const ciphertext = Buffer.concat([typeof plaintext === "string" ? cipher.update(plaintext, "utf8") : cipher.update(plaintext), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

/** Throws on a wrong key, wrong associated data, a tampered value, or a tag or IV of the wrong length. */
export function gcmDecrypt(key: Buffer, parts: GcmParts, associatedData?: Buffer | string): Buffer {
  if (parts.iv.length !== GCM_IV_BYTES) throw new Error("Invalid AES-GCM IV length.");
  if (parts.tag.length !== GCM_TAG_BYTES) throw new Error("Invalid AES-GCM tag length.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, parts.iv, { authTagLength: GCM_TAG_BYTES });
  if (associatedData !== undefined) decipher.setAAD(typeof associatedData === "string" ? Buffer.from(associatedData, "utf8") : associatedData);
  decipher.setAuthTag(parts.tag);
  return Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]);
}

/** The `<version>.<iv>.<tag>.<ciphertext>` base64url form most stored secrets use. */
export function formatGcmValue(version: string, parts: GcmParts): string {
  return [version, parts.iv.toString("base64url"), parts.tag.toString("base64url"), parts.ciphertext.toString("base64url")].join(".");
}

/** Splits `<version>.<iv>.<tag>.<ciphertext>`; null when the shape is wrong. */
export function parseGcmValue(value: string): { version: string; parts: GcmParts } | null {
  const pieces = value.split(".");
  if (pieces.length !== 4) return null;
  const [version, iv, tag, ciphertext] = pieces as [string, string, string, string];
  if (!version || !iv || !tag || !ciphertext) return null;
  return { version, parts: { iv: Buffer.from(iv, "base64url"), tag: Buffer.from(tag, "base64url"), ciphertext: Buffer.from(ciphertext, "base64url") } };
}
