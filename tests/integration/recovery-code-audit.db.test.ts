import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "", email: "" }));
const recent = vi.hoisted(() => ({ value: true }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, checkSignInRateLimit: async () => ({ limited: false, accountLimitTripped: false }) }));
vi.mock("@/lib/permissions", () => ({ requireAuth: async () => ({ user: identity }) }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => recent.value }));

import { prisma } from "@/lib/db";
import { verifyPasswordCredentials } from "@/lib/credentialsAuth";
import { createMfaEnrollment, encryptMfaSecret, hashRecoveryCode } from "@/lib/mfa";
import { disableMfa, regenerateRecoveryCodes } from "@/app/actions/security";

const suffix = randomUUID().replaceAll("-", "");
const PASSWORD = "correct horse battery staple";
const OLD_CODES = ["AAAA-BBBB-CCCC", "1111-2222-3333", "DDDD-EEEE-FFFF"];
const enrollment = createMfaEnrollment("recovery-audit@example.test");
const otp = OTPAuth.URI.parse(enrollment.uri) as OTPAuth.TOTP;

/** Three codes are valid at any moment (window 1); each can be claimed once. */
const validCodes = () => [-1, 0, 1].map((step) => otp.generate({ timestamp: Date.now() + step * 30_000 }));
function wrongCode() {
  const valid = new Set(validCodes());
  let candidate = 0;
  while (valid.has(String(candidate).padStart(6, "0"))) candidate += 1;
  return String(candidate).padStart(6, "0");
}

const signIn = (totp: string) => verifyPasswordCredentials({ email: identity.email, password: PASSWORD, totp });
const audits = (action?: string) =>
  prisma.auditEvent.findMany({ where: { actorUserId: identity.id, ...(action ? { action } : {}) }, orderBy: { createdAt: "asc" } });
const account = () => prisma.user.findUniqueOrThrow({ where: { id: identity.id }, select: { recoveryCodeHashes: true, sessionVersion: true, mfaEnabledAt: true } });

describe.sequential("recovery codes: audit of use and regeneration", () => {
  beforeAll(async () => {
    process.env.AUTH_SECRET = "integration-auth-secret-with-at-least-32-characters";
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    const user = await prisma.user.create({
      data: { email: `recovery-audit-${suffix}@example.test`, emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) },
    });
    identity.id = user.id;
    identity.email = user.email!;
  });

  beforeEach(async () => {
    recent.value = true;
    // Claimed codes of an earlier test must not make a correct code look wrong.
    await prisma.verificationToken.deleteMany({ where: { identifier: "mfa-replay" } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: identity.id } });
    await prisma.user.update({
      where: { id: identity.id },
      data: { mfaSecretEncrypted: encryptMfaSecret(enrollment.secret, { userId: identity.id, purpose: "seed" }), mfaEnabledAt: new Date(), recoveryCodeHashes: OLD_CODES.map((code) => hashRecoveryCode(identity.id, code)), mfaFailedAttempts: 0, mfaLastFailedAt: null },
    });
  });

  afterAll(async () => {
    await prisma.verificationToken.deleteMany({ where: { identifier: "mfa-replay" } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: identity.id } });
    await prisma.user.deleteMany({ where: { id: identity.id } });
    await prisma.$disconnect();
  });

  it("records a sign-in with a recovery code, once, without the code", async () => {
    await expect(signIn(wrongCode())).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(signIn("ZZZZ-ZZZZ-ZZZZ")).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(signIn(validCodes()[1]!)).resolves.toMatchObject({ ok: true });
    await expect(audits("MFA_RECOVERY_CODE_USED")).resolves.toHaveLength(0);

    await expect(signIn(OLD_CODES[0]!)).resolves.toMatchObject({ ok: true, user: { id: identity.id } });
    await expect(signIn(OLD_CODES[0]!)).resolves.toEqual({ ok: false, reason: "invalid" });
    const used = await audits("MFA_RECOVERY_CODE_USED");
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ targetType: "User", targetId: identity.id, metadata: { context: "sign_in" } });
    const serialized = JSON.stringify(used);
    for (const code of OLD_CODES) {
      expect(serialized).not.toContain(code);
      expect(serialized).not.toContain(code.replaceAll("-", ""));
      expect(serialized).not.toContain(hashRecoveryCode(identity.id, code));
    }
    expect((await account()).recoveryCodeHashes).toHaveLength(OLD_CODES.length - 1);
  });

  it("records one use when the same recovery code arrives twice at once", async () => {
    const results = await Promise.all([signIn(OLD_CODES[1]!), signIn(OLD_CODES[1]!)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    await expect(audits("MFA_RECOVERY_CODE_USED")).resolves.toHaveLength(1);
  });

  it("replaces the codes behind a recent sign-in and a current authenticator code", async () => {
    const before = await account();
    const result = await regenerateRecoveryCodes({ code: validCodes()[1]! });
    if (!result.ok || !result.data) throw new Error("Expected new recovery codes.");
    const fresh = result.data.recoveryCodes;
    expect(fresh).toHaveLength(10);
    expect(new Set(fresh).size).toBe(10);
    for (const code of fresh) expect(code).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);

    const after = await account();
    expect(after.recoveryCodeHashes.slice().sort()).toEqual(fresh.map((code) => hashRecoveryCode(identity.id, code)).sort());
    // The authenticator and every session stay as they were.
    expect(after.sessionVersion).toBe(before.sessionVersion);
    expect(after.mfaEnabledAt).not.toBeNull();

    const events = await audits();
    expect(events.map((event) => event.action)).toEqual(["MFA_RECOVERY_CODES_REGENERATED"]);
    expect(events[0]).toMatchObject({ targetType: "User", targetId: identity.id, metadata: null });
    const serialized = JSON.stringify(events);
    for (const code of fresh) {
      expect(serialized).not.toContain(code);
      expect(serialized).not.toContain(hashRecoveryCode(identity.id, code));
    }

    // Old codes are void; a new one signs in once and is recorded.
    await expect(signIn(OLD_CODES[0]!)).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(signIn(fresh[3]!)).resolves.toMatchObject({ ok: true });
    await expect(audits("MFA_RECOVERY_CODE_USED")).resolves.toHaveLength(1);
    expect((await account()).recoveryCodeHashes).toHaveLength(9);
  });

  it("refuses to replace the codes without a recent sign-in, with a recovery code, or with a wrong or replayed code", async () => {
    const original = (await account()).recoveryCodeHashes;

    recent.value = false;
    await expect(regenerateRecoveryCodes({ code: validCodes()[1]! })).resolves.toEqual({ ok: false, error: "Sign in again before replacing recovery codes." });
    recent.value = true;

    await expect(regenerateRecoveryCodes({ code: OLD_CODES[0]! })).resolves.toEqual({ ok: false, error: "Enter the six-digit code from your authenticator app." });
    await expect(regenerateRecoveryCodes({ code: wrongCode() })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    expect((await account()).recoveryCodeHashes).toEqual(original);
    // Only the wrong authenticator code is recorded, as a second-factor failure (lib/mfaLockout.ts).
    expect((await audits()).map((event) => [event.action, event.metadata])).toEqual([["MFA_CHALLENGE_FAILED", { surface: "regenerate_recovery_codes", failedAttempts: 1 }]]);

    // A code already used to sign in cannot be replayed to mint recovery codes.
    const code = validCodes()[1]!;
    await expect(signIn(code)).resolves.toMatchObject({ ok: true });
    await expect(regenerateRecoveryCodes({ code })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    expect((await account()).recoveryCodeHashes).toEqual(original);

    await prisma.user.update({ where: { id: identity.id }, data: { mfaSecretEncrypted: null, mfaEnabledAt: null } });
    await expect(regenerateRecoveryCodes({ code: validCodes()[2]! })).resolves.toEqual({ ok: false, error: "MFA is not enabled." });
  });

  it("records a recovery code used to disable MFA", async () => {
    await expect(disableMfa({ code: OLD_CODES[2]! })).resolves.toEqual({ ok: true });
    const events = await audits();
    expect(events.map((event) => event.action).sort()).toEqual(["MFA_DISABLED", "MFA_RECOVERY_CODE_USED"]);
    expect(events.find((event) => event.action === "MFA_RECOVERY_CODE_USED")!.metadata).toEqual({ context: "disable_mfa" });
    expect(JSON.stringify(events)).not.toContain(OLD_CODES[2]!);

    // Disabling with an authenticator code spends no recovery code and records none.
    await prisma.auditEvent.deleteMany({ where: { actorUserId: identity.id } });
    await prisma.user.update({
      where: { id: identity.id },
      data: { mfaSecretEncrypted: encryptMfaSecret(enrollment.secret, { userId: identity.id, purpose: "seed" }), mfaEnabledAt: new Date(), recoveryCodeHashes: OLD_CODES.map((code) => hashRecoveryCode(identity.id, code)) },
    });
    await expect(disableMfa({ code: validCodes()[1]! })).resolves.toEqual({ ok: true });
    expect((await audits()).map((event) => event.action)).toEqual(["MFA_DISABLED"]);
  });
});
