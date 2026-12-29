import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Wrong passwords for an existing account are audited
 * (SIGN_IN_PASSWORD_FAILED), at most once per account per window, never for
 * an unknown address, and with nothing but the account as target.
 */

const mocks = vi.hoisted(() => ({ find: vi.fn(), compare: vi.fn(), limit: vi.fn(), audit: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: { user: { findUnique: mocks.find }, auditEvent: { create: mocks.audit } } }));
vi.mock("bcryptjs", () => ({ default: { compare: mocks.compare } }));
vi.mock("@/lib/actionRateLimit", () => ({ checkSignInRateLimit: mocks.limit }));
const counts = vi.hoisted(() => new Map<string, number>());
// A deterministic stand-in for the Redis counter, so the test never depends on REDIS_URL.
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  recordRateLimitHit: async (bucket: string, id: string) => {
    const key = `${bucket}:${id}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return { count, max: 1 };
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import { noteFailedPasswordSignIn, verifyPasswordCredentials } from "@/lib/credentialsAuth";

let n = 0;
beforeEach(() => {
  vi.clearAllMocks();
  n += 1;
  mocks.limit.mockResolvedValue({ limited: false, accountLimitTripped: false });
  mocks.compare.mockResolvedValue(false);
  mocks.find.mockResolvedValue({ id: `user_${n}`, email: "person@example.test", passwordHash: "hash", emailVerified: new Date(), mfaSecretEncrypted: null, sessionVersion: 0, deleteScheduledAt: null });
  mocks.audit.mockResolvedValue({});
});

describe("failed password sign-in audit", () => {
  it("records one row per account per window, with the account as target only", async () => {
    for (let i = 0; i < 4; i += 1) {
      await expect(verifyPasswordCredentials({ email: "person@example.test", password: `guess-${i}` })).resolves.toEqual({ ok: false, reason: "invalid" });
    }
    await vi.waitFor(() => expect(mocks.audit).toHaveBeenCalledTimes(1));
    expect(mocks.audit).toHaveBeenCalledWith({ data: { action: "SIGN_IN_PASSWORD_FAILED", targetType: "User", targetId: `user_${n}` } });
    const written = JSON.stringify(mocks.audit.mock.calls);
    expect(written).not.toContain("person@example.test");
    expect(written).not.toContain("guess-");
  });

  it("writes nothing for an unknown address, or for a correct password", async () => {
    mocks.find.mockResolvedValue(null);
    await expect(verifyPasswordCredentials({ email: "nobody@example.test", password: "guess" })).resolves.toEqual({ ok: false, reason: "invalid" });
    mocks.find.mockResolvedValue({ id: `user_${n}`, email: "person@example.test", passwordHash: "hash", emailVerified: new Date(), mfaSecretEncrypted: null, sessionVersion: 0, deleteScheduledAt: null });
    mocks.compare.mockResolvedValue(true);
    await expect(verifyPasswordCredentials({ email: "person@example.test", password: "right" })).resolves.toMatchObject({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("never throws when the audit row can't be written", async () => {
    mocks.audit.mockRejectedValueOnce(new Error("database unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(noteFailedPasswordSignIn("user_audit_down")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[auth] Could not record a failed sign-in");
    warn.mockRestore();
  });
});
