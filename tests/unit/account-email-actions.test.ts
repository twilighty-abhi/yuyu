import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireAuth: vi.fn(),
  rateLimit: vi.fn(),
  confirm: vi.fn(),
  request: vi.fn(),
  proof: vi.fn(),
  refusal: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/permissions", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: vi.fn(async () => true) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/core/accountEmail", async () => {
  const { z } = await import("@/lib/zod");
  return {
    EMAIL_CHANGE_SIGN_IN_REQUIRED: "sign-in-required",
    confirmEmailChange: mocks.confirm,
    cancelEmailChange: vi.fn(),
    requestEmailChange: mocks.request,
    emailChangeRefusal: mocks.refusal,
    requestEmailChangeSchema: z.object({ email: z.string().trim().toLowerCase().email().max(254) }).strict(),
  };
});
vi.mock("@/lib/accountProof", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/accountProof")>()), verifyAccountProof: mocks.proof }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { confirmEmailChangeAction, requestEmailChangeAction } from "@/app/actions/account-email";

/*
 * The confirm action is where the caller's identity is established
 * (docs/ACCOUNT_DELETION.md, "Changing your email"): the core compares the id
 * it is handed with the link's, so that id must come from the session alone.
 */

const token = "a".repeat(64);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
  mocks.rateLimit.mockResolvedValue(false);
  mocks.confirm.mockResolvedValue({ ok: true, data: { email: "new@example.test" } });
  mocks.requireAuth.mockResolvedValue({ user: { id: "user_1" } });
  mocks.request.mockResolvedValue({ ok: true, data: { pendingEmail: "new@example.test" } });
  mocks.proof.mockResolvedValue({ ok: true });
  mocks.refusal.mockResolvedValue(null);
});

describe("requestEmailChangeAction", () => {
  it("asks for proof of the account (password or authenticator code) and passes the core only the address", async () => {
    await expect(requestEmailChangeAction({ email: "New@Example.test", currentPassword: "correct horse" })).resolves.toEqual({ ok: true, data: { pendingEmail: "new@example.test" } });
    expect(mocks.proof).toHaveBeenCalledWith("user_1", "change_email", { currentPassword: "correct horse" });
    expect(mocks.request).toHaveBeenCalledWith("user_1", { email: "new@example.test" });
    await requestEmailChangeAction({ email: "new@example.test", code: "123456" });
    expect(mocks.proof).toHaveBeenLastCalledWith("user_1", "change_email", { code: "123456" });
  });

  it("changes nothing when the proof is missing or wrong", async () => {
    mocks.proof.mockResolvedValue({ ok: false, error: "Current password is incorrect." });
    await expect(requestEmailChangeAction({ email: "new@example.test", currentPassword: "wrong" })).resolves.toEqual({ ok: false, error: "Current password is incorrect." });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("answers a pending deletion or the same address before the proof, so no code is used up", async () => {
    for (const refusal of [{ ok: false, error: "That's already your email address." }, { ok: false, error: "Your email address can't be changed right now." }]) {
      mocks.refusal.mockResolvedValueOnce(refusal);
      await expect(requestEmailChangeAction({ email: "same@example.test", code: "123456" })).resolves.toEqual(refusal);
    }
    expect(mocks.refusal).toHaveBeenCalledWith("user_1", "same@example.test");
    expect(mocks.proof).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("checks the address before the proof, so a typo never spends a code", async () => {
    expect((await requestEmailChangeAction({ email: "not-an-address", code: "123456" })).ok).toBe(false);
    expect((await requestEmailChangeAction({ email: "new@example.test", code: "123456", userId: "user_2" })).ok).toBe(false);
    expect(mocks.proof).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });
});

describe("confirmEmailChangeAction", () => {
  it("answers a signed-out caller with the sign-in answer and never reaches the core", async () => {
    for (const session of [null, {}, { user: {} }, { user: { id: "" } }]) {
      mocks.auth.mockResolvedValueOnce(session);
      await expect(confirmEmailChangeAction({ token })).resolves.toEqual({ ok: false, error: "sign-in-required", reauthRequired: true });
    }
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
  });

  it("passes the core exactly the session's own user id", async () => {
    await expect(confirmEmailChangeAction({ token })).resolves.toEqual({ ok: true, data: { email: "new@example.test" } });
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).toHaveBeenCalledWith(token, "user_1");
    expect(mocks.rateLimit).toHaveBeenCalledWith("auth", "user_1");
  });

  it("rejects input with extra keys, so no id can be supplied by the caller", async () => {
    for (const input of [{ token, userId: "user_2" }, { token, actorUserId: "user_2" }, { token: 1 }, { token: "a".repeat(129) }, {}, null]) {
      const result = await confirmEmailChangeAction(input);
      expect(result.ok).toBe(false);
    }
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("stops at the rate limit before the core", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    expect((await confirmEmailChangeAction({ token })).ok).toBe(false);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
});
