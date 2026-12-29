import crypto from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeOperationalError } from "@/lib/redactSensitiveText";
import { decryptInstanceConfigSecret, encryptInstanceConfigSecret, encryptPrefixedInstanceValue, InstanceSecretUnreadableError } from "@/lib/instanceConfigSecrets";

const keyA = crypto.randomBytes(32).toString("base64");
const keyB = crypto.randomBytes(32).toString("base64");

/** What releases before purpose binding wrote: "v1", the instance subkey, no associated data. */
function legacyV1(value: string, rawKey: string) {
  const key = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(rawKey, "base64"), Buffer.alloc(0), "yuyu-instance-service-settings-v1", 32));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

describe("instance configuration secrets", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("round-trips with the same key and purpose, as v2", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyA);
    const encrypted = encryptInstanceConfigSecret("fixture-secret", "smtpPassword");
    expect(encrypted.startsWith("v2.")).toBe(true);
    expect(decryptInstanceConfigSecret(encrypted, "smtpPassword")).toBe("fixture-secret");
  });

  it("binds a value to its purpose: moved to another column, or read without one, it does not decrypt", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyA);
    const encrypted = encryptInstanceConfigSecret("fixture-secret", "smtpPassword");
    expect(() => decryptInstanceConfigSecret(encrypted, "opsWebhookUrl")).toThrow(InstanceSecretUnreadableError);
    expect(() => decryptInstanceConfigSecret(encrypted)).toThrow(InstanceSecretUnreadableError);
    const provider = encryptInstanceConfigSecret("fixture-secret", "emailProviderWebhookSecret:POSTMARK");
    expect(() => decryptInstanceConfigSecret(provider, "emailProviderWebhookSecret:MAILGUN")).toThrow(InstanceSecretUnreadableError);
  });

  it("still reads v1 values saved before purposes existed, for any purpose", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyA);
    const legacy = legacyV1("legacy-secret", keyA);
    expect(decryptInstanceConfigSecret(legacy, "smtpPassword")).toBe("legacy-secret");
    expect(decryptInstanceConfigSecret(legacy)).toBe("legacy-secret");
  });

  it("keeps per-row prefixed values in the v1 form every running release can read", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyA);
    const encrypted = encryptPrefixedInstanceValue("push-app-token:v1:android:token");
    expect(encrypted.startsWith("v1.")).toBe(true);
    expect(decryptInstanceConfigSecret(encrypted)).toBe("push-app-token:v1:android:token");
  });

  it("refuses a push or pass token moved into a purpose-bound column", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyA);
    for (const value of ["push-web-subscription:v1:{}", "push-app-token:v1:android:token", "wallet-apns-push-token:v1:abc"]) {
      const encrypted = encryptPrefixedInstanceValue(value);
      // Its own reader (no purpose) still gets it.
      expect(decryptInstanceConfigSecret(encrypted)).toBe(value);
      for (const purpose of ["smtpPassword", "opsWebhookUrl", "notionClientSecret", "emailProviderWebhookSecret:POSTMARK"] as const) {
        expect(() => decryptInstanceConfigSecret(encrypted, purpose)).toThrow(InstanceSecretUnreadableError);
      }
    }
  });

  it("refuses a tag cut short instead of checking fewer bits", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyA);
    for (const encrypted of [encryptInstanceConfigSecret("fixture-secret", "smtpPassword"), legacyV1("legacy-secret", keyA)]) {
      const [version, iv, tag, body] = encrypted.split(".");
      for (const length of [4, 8, 12, 15]) {
        const short = Buffer.from(tag!, "base64url").subarray(0, length).toString("base64url");
        expect(() => decryptInstanceConfigSecret([version, iv, short, body].join("."), "smtpPassword")).toThrow(InstanceSecretUnreadableError);
      }
    }
  });

  it("throws a named, operator-readable error for a different or rotated key", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyA);
    const encrypted = encryptInstanceConfigSecret("fixture-secret", "smtpPassword");
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyB);
    let error: unknown;
    try {
      decryptInstanceConfigSecret(encrypted, "smtpPassword");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(InstanceSecretUnreadableError);
    expect((error as Error).message).toContain("MFA_ENCRYPTION_KEY");
    expect(describeOperationalError(error)).toBe("InstanceSecretUnreadableError (ESECRETUNREADABLE)");
  });

  it("treats malformed ciphertext as unreadable", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", keyA);
    expect(() => decryptInstanceConfigSecret("garbage", "smtpPassword")).toThrow(InstanceSecretUnreadableError);
  });
});
