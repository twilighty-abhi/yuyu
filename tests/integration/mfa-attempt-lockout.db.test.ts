import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Never let an ambient Redis or base URL leak into this suite.
process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";

const identity = vi.hoisted(() => ({ id: "", email: "" }));
const cookieSet = vi.hoisted(() => vi.fn());
// The request rate limiter is switched off on purpose: this suite proves the
// per-account count holds without it.
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, checkSignInRateLimit: async () => ({ limited: false, accountLimitTripped: false }) }));
vi.mock("@/lib/permissions", () => ({
  requireAuth: async () => ({ user: identity }),
  requireSuperAdmin: async () => ({ user: identity, authenticatedAt: Date.now() }),
}));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => true }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ set: cookieSet }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import { verifyPasswordCredentials } from "@/lib/credentialsAuth";
import { createMfaEnrollment, encryptMfaSecret, hashRecoveryCode } from "@/lib/mfa";
import { MFA_FAILURE_MEMORY_MS, MFA_FREE_FAILED_ATTEMPTS } from "@/lib/mfaLockout";
import { disableMfa, regenerateRecoveryCodes } from "@/app/actions/security";
import { confirmPasswordReset } from "@/app/actions/password-reset";
import { verifySuperAdminMfa } from "@/app/actions/super-admin-mfa";
import { POST as mobileLogin } from "@/app/api/mobile/v1/auth/login/route";

const suffix = randomUUID().replaceAll("-", "");
const PASSWORD = "correct horse battery staple";
const RECOVERY_CODE = "AAAA-BBBB-CCCC";
const enrollment = createMfaEnrollment("lockout@example.test");
const otp = OTPAuth.URI.parse(enrollment.uri) as OTPAuth.TOTP;

/** Three codes are valid at any moment (window 1); each can be claimed once. */
const validCodes = () => [-1, 0, 1].map((step) => otp.generate({ timestamp: Date.now() + step * 30_000 }));
function wrongCode() {
  const valid = new Set(validCodes());
  let candidate = 0;
  while (valid.has(String(candidate).padStart(6, "0"))) candidate += 1;
  return String(candidate).padStart(6, "0");
}

const signIn = (totp: string, password = PASSWORD) => verifyPasswordCredentials({ email: identity.email, password, totp });
const state = () => prisma.user.findUniqueOrThrow({ where: { id: identity.id }, select: { mfaFailedAttempts: true, mfaLastFailedAt: true } });
const notices = () => prisma.outboxMessage.findMany({ where: { kind: "mfa-lockout-notice", payload: { path: ["to"], equals: identity.email } } });
const failedAudits = () => prisma.auditEvent.findMany({ where: { action: "MFA_CHALLENGE_FAILED", actorUserId: identity.id }, orderBy: { createdAt: "asc" } });
const lockAudits = () => prisma.auditEvent.findMany({ where: { action: "MFA_CHALLENGE_LOCKED", actorUserId: identity.id }, orderBy: { createdAt: "asc" } });
const setState = (mfaFailedAttempts: number, secondsAgo: number | null) =>
  prisma.user.update({
    where: { id: identity.id },
    data: { mfaFailedAttempts, mfaLastFailedAt: secondsAgo === null ? null : new Date(Date.now() - secondsAgo * 1000) },
  });

describe.sequential("second-factor attempt lockout", () => {
  beforeAll(async () => {
    process.env.AUTH_SECRET = "integration-auth-secret-with-at-least-32-characters";
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    const user = await prisma.user.create({
      data: { email: `mfa-lockout-${suffix}@example.test`, emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) },
    });
    identity.id = user.id;
    identity.email = user.email!;
  });

  beforeEach(async () => {
    cookieSet.mockClear();
    // Claimed codes of an earlier test must not make a correct code look wrong.
    await prisma.verificationToken.deleteMany({ where: { identifier: "mfa-replay" } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: identity.id } });
    await prisma.outboxMessage.deleteMany({ where: { kind: "mfa-lockout-notice", payload: { path: ["to"], equals: identity.email } } });
    await prisma.user.update({
      where: { id: identity.id },
      data: {
        mfaSecretEncrypted: encryptMfaSecret(enrollment.secret, { userId: identity.id, purpose: "seed" }),
        mfaEnabledAt: new Date(),
        recoveryCodeHashes: [hashRecoveryCode(identity.id, RECOVERY_CODE)],
        mfaFailedAttempts: 0,
        mfaLastFailedAt: null,
      },
    });
  });

  afterAll(async () => {
    await prisma.outboxMessage.deleteMany({ where: { kind: "mfa-lockout-notice", payload: { path: ["to"], equals: identity.email } } });
    await prisma.verificationToken.deleteMany({ where: { identifier: "mfa-replay" } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: identity.id } });
    await prisma.user.deleteMany({ where: { id: identity.id } });
    await prisma.$disconnect();
  });

  it("refuses even a correct code after five wrong ones, and audits the wrong code that started the wait", async () => {
    const wrong = wrongCode();
    for (let attempt = 0; attempt < MFA_FREE_FAILED_ATTEMPTS; attempt += 1) {
      await expect(signIn(wrong)).resolves.toEqual({ ok: false, reason: "invalid" });
    }

    const refused = await signIn(validCodes()[1]!);
    expect(refused).toMatchObject({ ok: false, reason: "mfa_locked" });
    const retryAfterSeconds = (refused as { retryAfterSeconds: number }).retryAfterSeconds;
    expect(retryAfterSeconds).toBeGreaterThan(0);
    expect(retryAfterSeconds).toBeLessThanOrEqual(60);
    // A recovery code is not looked at either, and stays unused.
    await expect(signIn(RECOVERY_CODE)).resolves.toMatchObject({ ok: false, reason: "mfa_locked" });
    await expect(prisma.user.findUniqueOrThrow({ where: { id: identity.id }, select: { recoveryCodeHashes: true } }))
      .resolves.toEqual({ recoveryCodeHashes: [hashRecoveryCode(identity.id, RECOVERY_CODE)] });

    // Refused attempts are not counted, so the wait does not grow while it runs.
    expect((await state()).mfaFailedAttempts).toBe(MFA_FREE_FAILED_ATTEMPTS);
    const audits = await lockAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetType: "User", targetId: identity.id, metadata: { surface: "sign_in", failedAttempts: 5, lockSeconds: 60 } });
    expect(JSON.stringify(audits[0]!.metadata)).not.toContain(wrong);
    // Every wrong code is recorded (counts only), and the owner is told once.
    const failures = await failedAudits();
    expect(failures.map((event) => event.metadata)).toEqual([1, 2, 3, 4, 5].map((failedAttempts) => ({ surface: "sign_in", failedAttempts })));
    expect(JSON.stringify(failures)).not.toContain(wrong);
    const queued = await notices();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.payload).toEqual({ to: identity.email, surface: "sign_in" });
  });

  it("doubles the wait with each further wrong code and clears the count on a correct one", async () => {
    await setState(5, 61);
    await expect(signIn(wrongCode())).resolves.toEqual({ ok: false, reason: "invalid" });
    expect((await state()).mfaFailedAttempts).toBe(6);
    expect((await lockAudits()).map((event) => event.metadata)).toEqual([{ surface: "sign_in", failedAttempts: 6, lockSeconds: 120 }]);
    // A wait that only grows does not send the owner a second email.
    await expect(notices()).resolves.toHaveLength(0);

    const refused = await signIn(validCodes()[1]!);
    expect(refused).toMatchObject({ ok: false, reason: "mfa_locked" });
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(60);

    await setState(6, 121);
    await expect(signIn(validCodes()[1]!)).resolves.toMatchObject({ ok: true, user: { id: identity.id } });
    expect(await state()).toEqual({ mfaFailedAttempts: 0, mfaLastFailedAt: null });

    // The ceiling is 15 minutes however long the run of wrong codes.
    await setState(40, 901);
    await expect(signIn(wrongCode())).resolves.toEqual({ ok: false, reason: "invalid" });
    expect((await lockAudits()).at(-1)!.metadata).toEqual({ surface: "sign_in", failedAttempts: 41, lockSeconds: 900 });
    await setState(41, 901);
    await expect(signIn(RECOVERY_CODE)).resolves.toMatchObject({ ok: true });
    expect(await state()).toEqual({ mfaFailedAttempts: 0, mfaLastFailedAt: null });
  });

  it("cannot be triggered, or observed, without the account password", async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await expect(signIn(wrongCode(), "not the password")).resolves.toEqual({ ok: false, reason: "invalid" });
    }
    expect(await state()).toEqual({ mfaFailedAttempts: 0, mfaLastFailedAt: null });
    await expect(lockAudits()).resolves.toHaveLength(0);

    await setState(5, 0);
    await expect(signIn(validCodes()[1]!, "not the password")).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(verifyPasswordCredentials({ email: identity.email, password: PASSWORD })).resolves.toEqual({ ok: false, reason: "mfa_required" });
    expect((await state()).mfaFailedAttempts).toBe(5);
  });

  it("holds under parallel guesses: only five of twelve are looked at", async () => {
    const wrong = wrongCode();
    const results = await Promise.all(Array.from({ length: 12 }, () => signIn(wrong)));
    expect(results.filter((result) => !result.ok && result.reason === "invalid")).toHaveLength(MFA_FREE_FAILED_ATTEMPTS);
    expect(results.filter((result) => !result.ok && result.reason === "mfa_locked")).toHaveLength(12 - MFA_FREE_FAILED_ATTEMPTS);
    expect((await state()).mfaFailedAttempts).toBe(MFA_FREE_FAILED_ATTEMPTS);
    await expect(lockAudits()).resolves.toHaveLength(1);
  });

  it("shares one count between sign-in, the super-admin step-up and disabling MFA", async () => {
    const wrong = wrongCode();
    for (let attempt = 0; attempt < 3; attempt += 1) await signIn(wrong);
    await expect(verifySuperAdminMfa({ code: wrong })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    await expect(disableMfa({ code: wrong })).resolves.toEqual({ ok: false, error: "Invalid authenticator or recovery code." });
    expect((await lockAudits()).map((event) => event.metadata)).toEqual([{ surface: "disable_mfa", failedAttempts: 5, lockSeconds: 60 }]);

    const [, current, next] = validCodes();
    await expect(verifySuperAdminMfa({ code: current! })).resolves.toEqual({ ok: false, error: "Too many incorrect codes. Try again in 1 minute." });
    await expect(disableMfa({ code: next! })).resolves.toEqual({ ok: false, error: "Too many incorrect codes. Try again in 1 minute." });
    await expect(disableMfa({ code: RECOVERY_CODE })).resolves.toEqual({ ok: false, error: "Too many incorrect codes. Try again in 1 minute." });
    expect(cookieSet).not.toHaveBeenCalled();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: identity.id } })).mfaEnabledAt).not.toBeNull();

    await setState(5, 61);
    await expect(verifySuperAdminMfa({ code: current! })).resolves.toEqual({ ok: true });
    expect(cookieSet).toHaveBeenCalledOnce();
    expect(await state()).toEqual({ mfaFailedAttempts: 0, mfaLastFailedAt: null });
  });

  it("answers mobile sign-in with RATE_LIMITED and Retry-After while the wait runs", async () => {
    await setState(6, 10);
    const response = await mobileLogin(
      new Request("https://yuyu.test/api/mobile/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: identity.email, password: PASSWORD, totp: validCodes()[1], platform: "android" }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(response.status).toBe(429);
    const retryAfter = Number(response.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(60);
    expect(retryAfter).toBeLessThanOrEqual(110);
    await expect(response.json()).resolves.toEqual({ ok: false, error: { code: "RATE_LIMITED", message: "Too many incorrect codes. Try again in 2 minutes." } });
    await expect(prisma.mobileSession.count({ where: { userId: identity.id } })).resolves.toBe(0);
  });

  it("starts the count again after a day without an attempt", async () => {
    await setState(9, MFA_FAILURE_MEMORY_MS / 1000 + 60);
    await expect(signIn(wrongCode())).resolves.toEqual({ ok: false, reason: "invalid" });
    expect((await state()).mfaFailedAttempts).toBe(1);
    await expect(lockAudits()).resolves.toHaveLength(0);
  });

  it("does not count a server-side fault as a wrong code", async () => {
    await setState(4, 30);
    const before = await state();
    await prisma.user.update({ where: { id: identity.id }, data: { mfaSecretEncrypted: "v1.not.a.ciphertext" } });
    await expect(signIn(validCodes()[1]!)).rejects.toThrow();
    expect(await state()).toEqual(before);
    await expect(lockAudits()).resolves.toHaveLength(0);
  });

  it("counts wrong codes when replacing recovery codes, and refuses to replace them during a wait", async () => {
    const wrong = wrongCode();
    for (let attempt = 0; attempt < MFA_FREE_FAILED_ATTEMPTS; attempt += 1) {
      await expect(regenerateRecoveryCodes({ code: wrong })).resolves.toEqual({ ok: false, error: "Invalid authenticator code." });
    }
    expect((await state()).mfaFailedAttempts).toBe(MFA_FREE_FAILED_ATTEMPTS);
    expect((await failedAudits()).map((event) => event.metadata)).toContainEqual({ surface: "regenerate_recovery_codes", failedAttempts: 1 });
    expect((await lockAudits()).map((event) => event.metadata)).toEqual([{ surface: "regenerate_recovery_codes", failedAttempts: 5, lockSeconds: 60 }]);

    // A correct code during the wait gives out no new codes, and the old ones stay.
    await expect(regenerateRecoveryCodes({ code: validCodes()[1]! })).resolves.toEqual({ ok: false, error: "Too many incorrect codes. Try again in 1 minute." });
    await expect(prisma.user.findUniqueOrThrow({ where: { id: identity.id }, select: { recoveryCodeHashes: true } }))
      .resolves.toEqual({ recoveryCodeHashes: [hashRecoveryCode(identity.id, RECOVERY_CODE)] });
    await expect(prisma.auditEvent.count({ where: { actorUserId: identity.id, action: "MFA_RECOVERY_CODES_REGENERATED" } })).resolves.toBe(0);
  });

  it("keeps the count when the password is reset through the inbox", async () => {
    await setState(7, 10);
    const before = await state();
    const token = randomBytes(32).toString("hex");
    await prisma.verificationToken.create({ data: { identifier: `reset:${identity.email}`, token: createHash("sha256").update(token).digest("hex"), expires: new Date(Date.now() + 60_000) } });
    await expect(confirmPasswordReset({ email: identity.email, token, password: PASSWORD })).resolves.toMatchObject({ ok: true });
    // A mailbox is not a second factor: a reset gives nobody a fresh run of guesses.
    expect(await state()).toEqual(before);
    await expect(signIn(validCodes()[1]!)).resolves.toMatchObject({ ok: false, reason: "mfa_locked" });
    // Once the wait is over the authenticator, still on, works as before.
    await setState(0, null);
    await expect(signIn(validCodes()[1]!)).resolves.toMatchObject({ ok: true });
  });
});
