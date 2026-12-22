import crypto from "node:crypto";
import * as OTPAuth from "otpauth";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ executeRaw: vi.fn(), claim: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $executeRaw: dbMocks.executeRaw, verificationToken: { createMany: dbMocks.claim } } }));

const AUTH_SECRET = "unit-test-auth-secret-with-at-least-32-characters";
const RAW_KEY = Buffer.alloc(32, 7);
const SEED = "JBSWY3DPEHPK3PXP";
const USER = { userId: "user_1", purpose: "seed" } as const;

/*
 * Values produced by main b223291's lib/mfa.ts (run on the ThinkPad with the
 * synthetic AUTH_SECRET and MFA_ENCRYPTION_KEY above, before this change):
 * encryptMfaSecret(SEED), encryptMfaSecret(JSON.stringify({ secret: SEED,
 * sessionVersion: 0 })) and hashRecoveryCode("ABCD-EF12-3456"). Stored values
 * of this shape exist in every deployed database and must keep working.
 */
const MAIN_V1_SEED = "v1.11Gt9aGgfde32Sk3.dIBavFxk1XCDEOCnHFn7Xw.l_1ulSj2nMroFQGdQq9fEg";
const MAIN_V1_PENDING_SETUP = "v1.1sGGkkCyrJ1grES9.TBByW6Y-XoFNlH267keQxg._Tlsl8Hc3bx0DTX3iNAZ0jCK3CPMsDBE1n9sED0B9gmhqmJ3Gnts9gWqUwsKFpv_";
const MAIN_RECOVERY_HASH = "4407af9b8aa744fd535997b04328cf28c879b2a442e70876ed682135bb831ea9";

const hkdf = (label: string) => Buffer.from(crypto.hkdfSync("sha256", RAW_KEY, Buffer.alloc(0), label, 32));

beforeAll(() => {
  process.env.AUTH_SECRET = AUTH_SECRET;
  process.env.MFA_ENCRYPTION_KEY = RAW_KEY.toString("base64");
});

beforeEach(() => {
  dbMocks.executeRaw.mockReset();
  dbMocks.claim.mockReset();
  process.env.AUTH_SECRET = AUTH_SECRET;
});

describe("MFA security primitives", () => {
  it("encrypts authenticator seeds with authenticated encryption", async () => {
    const { decryptMfaSecret, encryptMfaSecret } = await import("@/lib/mfa");
    const encrypted = encryptMfaSecret(SEED, USER);
    expect(encrypted).not.toContain(SEED);
    expect(encrypted.startsWith("v2.")).toBe(true);
    expect(decryptMfaSecret(encrypted, USER)).toBe(SEED);
    const parts = encrypted.split(".");
    parts[3] = `${parts[3]![0] === "A" ? "B" : "A"}${parts[3]!.slice(1)}`;
    expect(() => decryptMfaSecret(parts.join("."), USER)).toThrow();
    expect(() => decryptMfaSecret(`v3.${encrypted.slice(3)}`, USER)).toThrow("Invalid encrypted MFA secret.");
  });

  it("binds a new seed ciphertext to its account and purpose", async () => {
    const { decryptMfaSecret, encryptMfaSecret } = await import("@/lib/mfa");
    const encrypted = encryptMfaSecret(SEED, USER);
    // Copied to another user's row, or a pending setup placed in the seed column.
    expect(() => decryptMfaSecret(encrypted, { userId: "user_2", purpose: "seed" })).toThrow();
    expect(() => decryptMfaSecret(encrypted, { userId: "user_1", purpose: "enrolment" })).toThrow();
    const pending = encryptMfaSecret("{}", { userId: "user_1", purpose: "enrolment" });
    expect(() => decryptMfaSecret(pending, USER)).toThrow();
    // Relabelling a new ciphertext as the unbound legacy format does not help either.
    expect(() => decryptMfaSecret(`v1.${encrypted.slice(3)}`, { userId: "user_2", purpose: "seed" })).toThrow();
  });

  it("derives the seed key instead of using MFA_ENCRYPTION_KEY raw", async () => {
    const { encryptMfaSecret } = await import("@/lib/mfa");
    const [, iv, tag, encrypted] = encryptMfaSecret(SEED, USER).split(".");
    const open = (key: Buffer) => {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv!, "base64url"));
      decipher.setAAD(Buffer.from("yuyu-mfa-seed:user_1", "utf8"));
      decipher.setAuthTag(Buffer.from(tag!, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(encrypted!, "base64url")), decipher.final()]).toString("utf8");
    };
    expect(() => open(RAW_KEY)).toThrow();
    expect(() => open(hkdf("yuyu-instance-service-settings-v1"))).toThrow();
    expect(open(hkdf("yuyu-mfa-seed-v2"))).toBe(SEED);
  });

  it("still reads seed and pending-setup ciphertexts written by main b223291", async () => {
    const { decryptMfaSecret } = await import("@/lib/mfa");
    expect(decryptMfaSecret(MAIN_V1_SEED, USER)).toBe(SEED);
    expect(JSON.parse(decryptMfaSecret(MAIN_V1_PENDING_SETUP, { userId: "user_1", purpose: "enrolment" }))).toEqual({ secret: SEED, sessionVersion: 0 });
    // A modified legacy value is still rejected.
    expect(() => decryptMfaSecret(MAIN_V1_SEED.replace(/.$/, (last) => (last === "A" ? "B" : "A")), USER)).toThrow();
  });

  it("validates current TOTP codes and hashes normalized recovery codes", async () => {
    const { createMfaEnrollment, hashRecoveryCode, verifyMfaCode } = await import("@/lib/mfa");
    const enrollment = createMfaEnrollment("person@example.com");
    const parsed = OTPAuth.URI.parse(enrollment.uri);
    if (!(parsed instanceof OTPAuth.TOTP)) throw new Error("Expected a TOTP URI.");
    expect(verifyMfaCode(enrollment.secret, "person@example.com", parsed.generate())).toBe(true);
    expect(hashRecoveryCode("user_1", "ABCD-EF12-3456")).toBe(hashRecoveryCode("user_1", "abcdef123456"));
  });

  it("keys new recovery-code hashes from MFA_ENCRYPTION_KEY, per account, with a version marker", async () => {
    const { hashRecoveryCode } = await import("@/lib/mfa");
    const hash = hashRecoveryCode("user_1", "ABCD-EF12-3456");
    expect(hash).toMatch(/^v2:[0-9a-f]{64}$/);
    expect(hash).toBe(`v2:${crypto.createHmac("sha256", hkdf("yuyu-mfa-recovery-code-v2")).update("user_1:ABCDEF123456").digest("hex")}`);
    expect(hashRecoveryCode("user_2", "ABCD-EF12-3456")).not.toBe(hash);
    // Rotating AUTH_SECRET no longer voids a stored recovery code.
    process.env.AUTH_SECRET = "a-rotated-auth-secret-with-at-least-32-characters";
    expect(hashRecoveryCode("user_1", "ABCD-EF12-3456")).toBe(hash);
  });

  it("still matches a recovery-code hash written by main b223291", async () => {
    const { hashRecoveryCode, recoveryCodeHashCandidates } = await import("@/lib/mfa");
    expect(recoveryCodeHashCandidates("user_1", "abcd ef12 3456")).toEqual([hashRecoveryCode("user_1", "ABCD-EF12-3456"), MAIN_RECOVERY_HASH]);
    expect(recoveryCodeHashCandidates("user_1", "ABCD-EF12-3457")).not.toContain(MAIN_RECOVERY_HASH);
  });

  it("accepts a recovery code only when PostgreSQL atomically removes it", async () => {
    const { consumeRecoveryCode, hashRecoveryCode } = await import("@/lib/mfa");
    dbMocks.executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    await expect(consumeRecoveryCode("user_1", "ABCD-EF12-3456")).resolves.toBe(true);
    await expect(consumeRecoveryCode("user_1", "ABCD-EF12-3456")).resolves.toBe(false);
    expect(dbMocks.executeRaw).toHaveBeenCalledTimes(2);
    // One statement looks for the current and the legacy form, for this user only.
    const [, ...values] = dbMocks.executeRaw.mock.calls[0]!;
    expect(values).toEqual([hashRecoveryCode("user_1", "ABCD-EF12-3456"), MAIN_RECOVERY_HASH, "user_1", hashRecoveryCode("user_1", "ABCD-EF12-3456"), MAIN_RECOVERY_HASH]);
  });

  it("claims a used TOTP with its own derived key, not the raw key", async () => {
    const { consumeMfaCode, createMfaEnrollment } = await import("@/lib/mfa");
    const enrollment = createMfaEnrollment("person@example.com");
    const parsed = OTPAuth.URI.parse(enrollment.uri) as OTPAuth.TOTP;
    dbMocks.claim.mockResolvedValue({ count: 1 });
    const step = Math.floor(Date.now() / 30_000);
    await expect(consumeMfaCode(enrollment.secret, "person@example.com", parsed.generate())).resolves.toBe(true);

    const { token, identifier } = dbMocks.claim.mock.calls[0]![0].data as { token: string; identifier: string };
    expect(identifier).toBe("mfa-replay");
    const digests = (key: Buffer) => [step - 1, step, step + 1].map((at) => crypto.createHmac("sha256", key).update(`totp-use:${enrollment.secret}:${at}`).digest("hex"));
    expect(digests(hkdf("yuyu-mfa-totp-replay-v1"))).toContain(token);
    expect(digests(RAW_KEY)).not.toContain(token);
    expect(digests(hkdf("yuyu-mfa-seed-v2"))).not.toContain(token);
  });

  it("removes a recovery code through the caller's transaction when one is passed", async () => {
    const { consumeRecoveryCode } = await import("@/lib/mfa");
    const tx = { $executeRaw: vi.fn().mockResolvedValue(1) };
    await expect(consumeRecoveryCode("user_1", "ABCD-EF12-3456", tx as never)).resolves.toBe(true);
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(dbMocks.executeRaw).not.toHaveBeenCalled();
  });
});
