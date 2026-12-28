import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireAuth: vi.fn(),
  rateLimit: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/permissions", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: vi.fn(async () => true) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/core/accountEmail", () => ({
  EMAIL_CHANGE_SIGN_IN_REQUIRED: "sign-in-required",
  confirmEmailChange: mocks.confirm,
  cancelEmailChange: vi.fn(),
  requestEmailChange: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { confirmEmailChangeAction } from "@/app/actions/account-email";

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
