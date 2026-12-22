import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rateLimit: vi.fn(), verifyEmail: vi.fn() }));

vi.mock("bcryptjs", () => ({ default: { hash: vi.fn() } }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/instanceSettings", () => ({ isNewUserRegistrationEnabled: vi.fn() }));
vi.mock("@/lib/emailVerification", () => ({ issueEmailVerification: vi.fn(), verifyEmail: mocks.verifyEmail }));
vi.mock("@/lib/db", () => ({ prisma: {} }));

import { confirmEmailVerification } from "@/app/actions/auth";

const token = "a".repeat(64);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rateLimit.mockResolvedValue(false);
  mocks.verifyEmail.mockResolvedValue("verified");
});

describe("email verification confirmation", () => {
  it("activates the account only with the link and the account password", async () => {
    await expect(confirmEmailVerification({ token, password: "the-account-password" }))
      .resolves.toEqual({ ok: true, data: { verified: true } });
    expect(mocks.verifyEmail).toHaveBeenCalledWith(token, "the-account-password");
  });

  it("refuses a link without a password before touching the token", async () => {
    const result = await confirmEmailVerification({ token });
    expect(result).toMatchObject({ ok: false, error: "Enter your password to confirm your email." });
    expect(mocks.verifyEmail).not.toHaveBeenCalled();
  });

  it("tells a mailbox owner who did not choose the password to reset it", async () => {
    mocks.verifyEmail.mockResolvedValue("wrong_password");
    const result = await confirmEmailVerification({ token, password: "not-the-account-password" });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("reset your password") });
  });

  it("keeps the generic answer for an invalid or expired link", async () => {
    mocks.verifyEmail.mockResolvedValue("invalid");
    await expect(confirmEmailVerification({ token, password: "the-account-password" }))
      .resolves.toEqual({ ok: false, error: "This verification link is invalid or has expired." });
    await expect(confirmEmailVerification({ token: "not-a-token", password: "the-account-password" }))
      .resolves.toEqual({ ok: false, error: "This verification link is invalid or has expired." });
  });

  it("limits password attempts per client address and per link", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(confirmEmailVerification({ token, password: "the-account-password" }))
      .resolves.toEqual({ ok: false, error: "Too many attempts. Please try again later." });
    expect(mocks.rateLimit).toHaveBeenCalledWith("auth", token);
    expect(mocks.verifyEmail).not.toHaveBeenCalled();
  });
});
