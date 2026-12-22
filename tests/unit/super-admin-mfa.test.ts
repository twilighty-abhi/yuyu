import { beforeEach, describe, expect, it } from "vitest";
import { createSuperAdminMfaProof, hasValidSuperAdminMfaProof, SUPER_ADMIN_MFA_MAX_AGE_SECONDS } from "@/lib/superAdminMfa";

describe("super-admin MFA proof", () => {
  beforeEach(() => {
    process.env.AUTH_SECRET = "unit-test-auth-secret-with-at-least-32-characters";
  });

  it("accepts a proof only for the verified user, session version and sign-in", () => {
    const now = 1_000_000;
    const signedInAt = 900_000;
    const proof = createSuperAdminMfaProof("user_1", 3, signedInAt, now);
    expect(hasValidSuperAdminMfaProof(proof, "user_1", 3, signedInAt, now + 1)).toBe(true);
    expect(hasValidSuperAdminMfaProof(proof, "user_2", 3, signedInAt, now + 1)).toBe(false);
    expect(hasValidSuperAdminMfaProof(proof, "user_1", 4, signedInAt, now + 1)).toBe(false);
  });

  it("does not survive signing out and in again", () => {
    const now = 1_000_000;
    const proof = createSuperAdminMfaProof("user_1", 3, 900_000, now);
    // The same account signs in again a moment later: a different sign-in, so a new step-up is needed.
    expect(hasValidSuperAdminMfaProof(proof, "user_1", 3, 950_000, now + 1)).toBe(false);
    // A session that does not say when it signed in never matches.
    expect(hasValidSuperAdminMfaProof(proof, "user_1", 3, undefined, now + 1)).toBe(false);
    expect(hasValidSuperAdminMfaProof(proof, "user_1", 3, Number.NaN, now + 1)).toBe(false);
  });

  it("rejects tampered and expired proofs", () => {
    const now = 1_000_000;
    const proof = createSuperAdminMfaProof("user_1", 3, 900_000, now);
    expect(hasValidSuperAdminMfaProof(`${proof}x`, "user_1", 3, 900_000, now + 1)).toBe(false);
    expect(hasValidSuperAdminMfaProof(proof, "user_1", 3, 900_000, now + SUPER_ADMIN_MFA_MAX_AGE_SECONDS * 1000)).toBe(false);
  });
});
