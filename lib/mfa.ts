import "server-only";

import crypto from "crypto";
import * as OTPAuth from "otpauth";
import { prisma } from "@/lib/db";

const ISSUER = "Yuyu Events";

function encryptionKey() {
  const raw = process.env.MFA_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== raw.replace(/=+$/, "")) {
    throw new Error("MFA_ENCRYPTION_KEY must be valid base64 for a 32-byte key.");
  }
  return key;
}

/*
 * Each use of MFA_ENCRYPTION_KEY has its own HKDF subkey (the pattern of
 * lib/instanceConfigSecrets.ts), so a value made for one purpose is useless
 * for another. The raw key is used only to read "v1" seed ciphertexts written
 * before this derivation existed. scripts/check-instance-secrets.mjs repeats
 * the seed label and associated data; keep the two in step.
 */
const SUBKEY_LABELS = {
  seed: "yuyu-mfa-seed-v2",
  replay: "yuyu-mfa-totp-replay-v1",
  recoveryCode: "yuyu-mfa-recovery-code-v2",
} as const;

function subkey(purpose: keyof typeof SUBKEY_LABELS) {
  return Buffer.from(crypto.hkdfSync("sha256", encryptionKey(), Buffer.alloc(0), SUBKEY_LABELS[purpose], 32));
}

/**
 * Whose secret a ciphertext holds and what it is: the stored authenticator
 * seed, or the pending setup kept while a user enrols. It is authenticated
 * with the ciphertext, so a value copied to another account, or a pending
 * setup placed in the seed column, does not decrypt.
 */
export type MfaSecretBinding = { userId: string; purpose: "seed" | "enrolment" };

function associatedData(binding: MfaSecretBinding) {
  return Buffer.from(`yuyu-mfa-${binding.purpose}:${binding.userId}`, "utf8");
}

export function encryptMfaSecret(secret: string, binding: MfaSecretBinding) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", subkey("seed"), iv);
  cipher.setAAD(associatedData(binding));
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return ["v2", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

/**
 * Reads "v2" values (derived subkey, bound to the user and purpose) and the
 * "v1" values every release before the derivation wrote (raw key, no binding).
 * A v1 value is left as stored: the previous release cannot read v2, so
 * rewriting seeds on use would turn an image rollback into a lockout.
 */
export function decryptMfaSecret(value: string, binding: MfaSecretBinding) {
  const [version, iv, tag, encrypted] = value.split(".");
  if ((version !== "v1" && version !== "v2") || !iv || !tag || !encrypted) throw new Error("Invalid encrypted MFA secret.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", version === "v2" ? subkey("seed") : encryptionKey(), Buffer.from(iv, "base64url"));
  if (version === "v2") decipher.setAAD(associatedData(binding));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
}

function totp(secret: string, email: string) {
  return new OTPAuth.TOTP({
    issuer: ISSUER,
    label: email,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secret),
  });
}

export function createMfaEnrollment(email: string) {
  const secret = new OTPAuth.Secret({ size: 20 }).base32;
  return { secret, uri: totp(secret, email).toString() };
}

export function verifyMfaCode(secret: string, email: string, input: string) {
  const token = input.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(token) && totp(secret, email).validate({ token, window: 1 }) !== null;
}

export function generateRecoveryCodes() {
  return Array.from({ length: 10 }, () => {
    const value = crypto.randomBytes(6).toString("hex").toUpperCase();
    return `${value.slice(0, 4)}-${value.slice(4, 8)}-${value.slice(8)}`;
  });
}

const normalizeRecoveryCode = (code: string) => code.replace(/[\s-]/g, "").toUpperCase();

/**
 * The stored form of a new recovery code: keyed with its own subkey of
 * MFA_ENCRYPTION_KEY (so rotating AUTH_SECRET does not void it) and bound to
 * the account (so a hash copied to another row matches nothing).
 */
export function hashRecoveryCode(userId: string, code: string) {
  const digest = crypto.createHmac("sha256", subkey("recoveryCode")).update(`${userId}:${normalizeRecoveryCode(code)}`).digest("hex");
  return `v2:${digest}`;
}

/** The form stored before the derivation: keyed with AUTH_SECRET, no version marker, no user. */
function legacyRecoveryCodeHash(code: string) {
  return crypto.createHmac("sha256", process.env.AUTH_SECRET ?? "").update(normalizeRecoveryCode(code)).digest("hex");
}

/**
 * Every stored form `code` can have for this account: the current hash, then
 * the legacy one. Codes issued before the derivation keep working until they
 * are used or replaced; they cannot be re-hashed without the code itself.
 */
export function recoveryCodeHashCandidates(userId: string, code: string): [current: string, legacy: string] {
  return [hashRecoveryCode(userId, code), legacyRecoveryCodeHash(code)];
}

/**
 * Atomically consume one recovery-code hash. Performing array removal inside
 * PostgreSQL prevents concurrent sign-ins from accepting the same code or
 * reintroducing a code through a stale read/replace update. Pass a
 * transaction client to record the use in the same transaction.
 */
export async function consumeRecoveryCode(userId: string, code: string, client: Pick<typeof prisma, "$executeRaw"> = prisma) {
  const [current, legacy] = recoveryCodeHashCandidates(userId, code);
  const consumed = await client.$executeRaw`
    UPDATE "User"
    SET "recoveryCodeHashes" = array_remove(array_remove("recoveryCodeHashes", ${current}), ${legacy})
    WHERE "id" = ${userId}
      AND (${current} = ANY("recoveryCodeHashes") OR ${legacy} = ANY("recoveryCodeHashes"))
  `;
  return consumed === 1;
}

/** A database uniqueness constraint rejects replay across workers and replicas. */
export async function consumeMfaCode(secret: string, email: string, input: string) {
  const token = input.replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(token)) return false;
  const now = Date.now();
  const delta = totp(secret, email).validate({ token, window: 1, timestamp: now });
  if (delta === null) return false;
  const step = Math.floor(now / 30_000) + delta;
  // Never persist the code or seed. Bind the claim to this seed and time step.
  const digest = crypto.createHmac("sha256", subkey("replay")).update(`totp-use:${secret}:${step}`).digest("hex");
  const claimed = await prisma.verificationToken.createMany({
    data: { identifier: "mfa-replay", token: digest, expires: new Date((step + 2) * 30_000) },
    skipDuplicates: true,
  });
  return claimed.count === 1;
}
