import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import bcrypt from "bcryptjs";
import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "", email: "" }));
const cookieSet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, checkSignInRateLimit: async () => ({ limited: false, accountLimitTripped: false }) }));
vi.mock("@/lib/permissions", () => ({
  requireAuth: async () => ({ user: identity }),
  requireSuperAdmin: async () => ({ user: identity, authenticatedAt: Date.now() }),
}));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => true }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ set: cookieSet }) }));

import { prisma } from "@/lib/db";
import { verifyPasswordCredentials } from "@/lib/credentialsAuth";
import { beginMfaEnrollment, confirmMfaEnrollment, disableMfa } from "@/app/actions/security";
import { verifySuperAdminMfa } from "@/app/actions/super-admin-mfa";

/*
 * Values produced by main b223291's lib/mfa.ts with the synthetic AUTH_SECRET
 * and MFA_ENCRYPTION_KEY set in beforeAll (the same fixtures as
 * tests/unit/mfa.test.ts): the stored seed for SEED and the stored hash of
 * LEGACY_RECOVERY_CODE. A database upgraded from main holds values like these.
 */
const SEED = "JBSWY3DPEHPK3PXP";
const MAIN_V1_SEED = "v1.11Gt9aGgfde32Sk3.dIBavFxk1XCDEOCnHFn7Xw.l_1ulSj2nMroFQGdQq9fEg";
const LEGACY_RECOVERY_CODE = "ABCD-EF12-3456";
const MAIN_RECOVERY_HASH = "4407af9b8aa744fd535997b04328cf28c879b2a442e70876ed682135bb831ea9";

const suffix = randomUUID().replaceAll("-", "");
const PASSWORD = "correct horse battery staple";
const users = { legacy: { id: "", email: "" }, other: { id: "", email: "" } };

const totpFor = (secret: string) => new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) });
/** Three codes are valid at any moment (window 1); each can be claimed once. */
const validCodes = (secret: string) => [-1, 0, 1].map((step) => totpFor(secret).generate({ timestamp: Date.now() + step * 30_000 }));
const signIn = (email: string, totp: string) => verifyPasswordCredentials({ email, password: PASSWORD, totp });
const stored = (id: string) => prisma.user.findUniqueOrThrow({ where: { id }, select: { mfaSecretEncrypted: true, recoveryCodeHashes: true, mfaEnabledAt: true } });
const actAs = (user: { id: string; email: string }) => Object.assign(identity, user);

describe.sequential("MFA key derivation keeps stored values working", () => {
  beforeAll(async () => {
    process.env.AUTH_SECRET = "unit-test-auth-secret-with-at-least-32-characters";
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    const passwordHash = await bcrypt.hash(PASSWORD, 4);
    for (const name of ["legacy", "other"] as const) {
      const user = await prisma.user.create({ data: { email: `mfa-keys-${name}-${suffix}@example.test`, emailVerified: new Date(), passwordHash } });
      users[name] = { id: user.id, email: user.email! };
    }
  });

  beforeEach(async () => {
    cookieSet.mockClear();
    // Claimed codes of an earlier test must not make a correct code look wrong.
    await prisma.verificationToken.deleteMany({ where: { identifier: "mfa-replay" } });
    await prisma.user.update({
      where: { id: users.legacy.id },
      data: { mfaSecretEncrypted: MAIN_V1_SEED, mfaEnabledAt: new Date(), recoveryCodeHashes: [MAIN_RECOVERY_HASH] },
    });
    await prisma.user.update({ where: { id: users.other.id }, data: { mfaSecretEncrypted: null, mfaEnabledAt: null, recoveryCodeHashes: [] } });
    actAs(users.legacy);
  });

  afterAll(async () => {
    await prisma.verificationToken.deleteMany({ where: { identifier: { in: ["mfa-replay", `mfa:${users.legacy.id}`, `mfa:${users.other.id}`] } } });
    await prisma.auditEvent.deleteMany({ where: { actorUserId: { in: [users.legacy.id, users.other.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [users.legacy.id, users.other.id] } } });
    await prisma.$disconnect();
  });

  it("signs in and passes the super-admin step-up with a seed stored by main, and leaves it as stored", async () => {
    const [previous, current] = validCodes(SEED);
    await expect(signIn(users.legacy.email, current!)).resolves.toMatchObject({ ok: true, user: { id: users.legacy.id } });
    // Still single use under the new replay key.
    await expect(signIn(users.legacy.email, current!)).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(verifySuperAdminMfa({ code: previous! })).resolves.toEqual({ ok: true });
    expect(cookieSet).toHaveBeenCalledOnce();
    // No rewrite on use: the previous release can still read this row after a rollback.
    expect((await stored(users.legacy.id)).mfaSecretEncrypted).toBe(MAIN_V1_SEED);
  });

  it("signs in once with a recovery code hashed by main", async () => {
    await expect(signIn(users.legacy.email, "abcd ef12 3456")).resolves.toMatchObject({ ok: true });
    expect((await stored(users.legacy.id)).recoveryCodeHashes).toEqual([]);
    await expect(signIn(users.legacy.email, LEGACY_RECOVERY_CODE)).resolves.toEqual({ ok: false, reason: "invalid" });
  });

  it("disables MFA with a recovery code hashed by main", async () => {
    await expect(disableMfa({ code: "ABCD-EF12-3457" })).resolves.toEqual({ ok: false, error: "Invalid authenticator or recovery code." });
    await expect(disableMfa({ code: LEGACY_RECOVERY_CODE })).resolves.toEqual({ ok: true });
    expect(await stored(users.legacy.id)).toEqual({ mfaSecretEncrypted: null, mfaEnabledAt: null, recoveryCodeHashes: [] });
  });

  it("asks a password account for its current password before an enrolment starts", async () => {
    actAs(users.other);
    await expect(beginMfaEnrollment()).resolves.toEqual({ ok: false, error: "Enter your current password." });
    await expect(beginMfaEnrollment({ currentPassword: "not the password" })).resolves.toEqual({ ok: false, error: "Current password is incorrect." });
    expect(await prisma.verificationToken.count({ where: { identifier: `mfa:${users.other.id}` } })).toBe(0);
  });

  it("writes versioned, account-bound values on a new enrolment, and they work", async () => {
    actAs(users.other);
    const begun = await beginMfaEnrollment({ currentPassword: PASSWORD });
    if (!begun.ok || !begun.data) throw new Error("Expected an enrolment.");
    const pending = await prisma.verificationToken.findFirstOrThrow({ where: { identifier: `mfa:${users.other.id}` } });
    expect(pending.token.startsWith("v2.")).toBe(true);

    const [previous, current, next] = validCodes(begun.data.secret);
    const confirmed = await confirmMfaEnrollment({ code: current! });
    if (!confirmed.ok || !confirmed.data) throw new Error("Expected recovery codes.");
    const row = await stored(users.other.id);
    expect(row.mfaSecretEncrypted!.startsWith("v2.")).toBe(true);
    expect(row.recoveryCodeHashes).toHaveLength(10);
    for (const hash of row.recoveryCodeHashes) expect(hash).toMatch(/^v2:[0-9a-f]{64}$/);

    // The code that turned MFA on was claimed: it can't be used again to sign in.
    await expect(signIn(users.other.email, current!)).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(signIn(users.other.email, previous!)).resolves.toMatchObject({ ok: true, user: { id: users.other.id } });
    await expect(signIn(users.other.email, confirmed.data.recoveryCodes[0]!)).resolves.toMatchObject({ ok: true });
    await expect(signIn(users.other.email, confirmed.data.recoveryCodes[0]!)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect((await stored(users.other.id)).recoveryCodeHashes).toHaveLength(9);

    // Rotating AUTH_SECRET does not void the new codes.
    const authSecret = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET = "a-rotated-auth-secret-with-at-least-32-characters";
    try {
      await expect(signIn(users.other.email, confirmed.data.recoveryCodes[1]!)).resolves.toMatchObject({ ok: true });
    } finally {
      process.env.AUTH_SECRET = authSecret;
    }
    await expect(disableMfa({ code: next! })).resolves.toEqual({ ok: true });
  });

  it("does not accept a new seed ciphertext or recovery hash moved to another account", async () => {
    actAs(users.other);
    const begun = await beginMfaEnrollment({ currentPassword: PASSWORD });
    if (!begun.ok || !begun.data) throw new Error("Expected an enrolment.");
    const pending = await prisma.verificationToken.findFirstOrThrow({ where: { identifier: `mfa:${users.other.id}` } });
    const [previous, current, next] = validCodes(begun.data.secret);
    const confirmed = await confirmMfaEnrollment({ code: current! });
    if (!confirmed.ok || !confirmed.data) throw new Error("Expected recovery codes.");
    const source = await stored(users.other.id);

    // What someone with write access to the database could do: copy the row values across.
    await prisma.user.update({
      where: { id: users.legacy.id },
      data: { mfaSecretEncrypted: source.mfaSecretEncrypted, recoveryCodeHashes: source.recoveryCodeHashes },
    });
    await expect(signIn(users.legacy.email, previous!)).rejects.toThrow();
    actAs(users.legacy);
    await expect(verifySuperAdminMfa({ code: next! })).resolves.toEqual({ ok: false, error: "Could not verify the authenticator code. Start again or contact an administrator." });
    expect(cookieSet).not.toHaveBeenCalled();

    // The copied recovery hashes match nothing on the other account.
    await prisma.user.update({ where: { id: users.legacy.id }, data: { mfaSecretEncrypted: MAIN_V1_SEED } });
    await expect(signIn(users.legacy.email, confirmed.data.recoveryCodes[0]!)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect((await stored(users.legacy.id)).recoveryCodeHashes).toHaveLength(10);

    // A pending setup is not a seed, even on its own account.
    await prisma.user.update({ where: { id: users.other.id }, data: { mfaSecretEncrypted: pending.token } });
    await expect(signIn(users.other.email, previous!)).rejects.toThrow();
  });

  it("the operator key check reads old and new seeds and reports one moved to another account", async () => {
    // Rows of other suites may exist in this database, so compare with the count without this suite's seeds.
    await prisma.user.update({ where: { id: users.legacy.id }, data: { mfaSecretEncrypted: null } });
    const baseline = unreadableSeeds();

    actAs(users.other);
    const begun = await beginMfaEnrollment({ currentPassword: PASSWORD });
    if (!begun.ok || !begun.data) throw new Error("Expected an enrolment.");
    expect((await confirmMfaEnrollment({ code: validCodes(begun.data.secret)[1]! })).ok).toBe(true);
    await prisma.user.update({ where: { id: users.legacy.id }, data: { mfaSecretEncrypted: MAIN_V1_SEED } });
    expect(unreadableSeeds()).toBe(baseline);

    const source = await stored(users.other.id);
    await prisma.user.update({ where: { id: users.legacy.id }, data: { mfaSecretEncrypted: source.mfaSecretEncrypted } });
    expect(unreadableSeeds()).toBe(baseline + 1);
  });
});

/** Runs scripts/check-instance-secrets.mjs as an operator would and returns how many stored seeds it could not read. */
function unreadableSeeds() {
  const run = spawnSync(process.execPath, ["scripts/check-instance-secrets.mjs"], { encoding: "utf8", env: process.env });
  const output = `${run.stdout}${run.stderr}`;
  if (!/Stored secrets decrypt|MFA_ENCRYPTION_KEY cannot decrypt/.test(output)) throw new Error(`check-instance-secrets did not finish (exit ${run.status}).`);
  return Number(/(\d+) of \d+ enrolled authenticator seed/.exec(output)?.[1] ?? 0);
}
