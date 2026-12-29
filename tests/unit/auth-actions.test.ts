import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  hash: vi.fn(),
  rateLimit: vi.fn(),
  registrationEnabled: vi.fn(),
  userFind: vi.fn(),
  userCreate: vi.fn(),
  transaction: vi.fn(),
  issueVerification: vi.fn(),
  mailboxLimited: vi.fn(),
  recordMailbox: vi.fn(),
}));

vi.mock("bcryptjs", () => ({ default: { hash: mocks.hash } }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit, isMailboxEmailRateLimited: mocks.mailboxLimited, recordMailboxEmail: mocks.recordMailbox }));
vi.mock("@/lib/instanceSettings", () => ({ isNewUserRegistrationEnabled: mocks.registrationEnabled }));
vi.mock("@/lib/emailVerification", () => ({
  issueEmailVerification: mocks.issueVerification,
  verifyEmail: vi.fn(),
}));

const tx = { user: { create: mocks.userCreate } };
vi.mock("@/lib/db", () => ({ prisma: {
  user: { findUnique: mocks.userFind },
  $transaction: mocks.transaction,
} }));

import { resendEmailVerification, signUpWithPassword } from "@/app/actions/auth";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.registrationEnabled.mockResolvedValue(true);
  mocks.rateLimit.mockResolvedValue(false);
  mocks.mailboxLimited.mockResolvedValue(false);
  mocks.issueVerification.mockResolvedValue(true);
  mocks.hash.mockResolvedValue("password-hash");
  mocks.userFind.mockResolvedValue(null);
  mocks.userCreate.mockResolvedValue({ id: "user_1", email: "person@example.test" });
  mocks.transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
});

describe("password account creation", () => {
  it("does not attach a password to an existing OAuth identity", async () => {
    mocks.userFind.mockResolvedValue({ id: "oauth_user", passwordHash: null });
    const result = await signUpWithPassword({ name: "Attacker", email: "person@example.test", password: "new-password" });
    expect(result).toEqual({ ok: true, data: { email: "person@example.test" } });
    expect(mocks.hash).toHaveBeenCalledOnce();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("answers a rate-limited caller the same for registered and unregistered addresses", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    const limited = { ok: false, error: "Too many attempts. Please try again later." };

    mocks.userFind.mockResolvedValue({ id: "existing_user", passwordHash: "hash" });
    await expect(signUpWithPassword({ name: "Person", email: "person@example.test", password: "new-password" }))
      .resolves.toEqual(limited);
    mocks.userFind.mockResolvedValue(null);
    await expect(signUpWithPassword({ name: "Person", email: "other@example.test", password: "new-password" }))
      .resolves.toEqual(limited);

    // The limiter runs before the lookup and before any password hashing.
    expect(mocks.rateLimit).toHaveBeenCalledWith("signup", "person@example.test");
    expect(mocks.userFind).not.toHaveBeenCalled();
    expect(mocks.hash).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("counts a sign-up for an existing address against the quota", async () => {
    mocks.userFind.mockResolvedValue({ id: "existing_user", passwordHash: "hash" });
    await expect(signUpWithPassword({ name: "Person", email: "person@example.test", password: "new-password" }))
      .resolves.toEqual({ ok: true, data: { email: "person@example.test" } });
    expect(mocks.rateLimit).toHaveBeenCalledWith("signup", "person@example.test");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("creates the user and verification outbox record in one transaction", async () => {
    await expect(signUpWithPassword({ name: "Person", email: "PERSON@example.test", password: "new-password" }))
      .resolves.toEqual({ ok: true, data: { email: "person@example.test" } });
    expect(mocks.userCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: { name: "Person", email: "person@example.test", passwordHash: "password-hash" },
    }));
    expect(mocks.issueVerification).toHaveBeenCalledWith({ id: "user_1", email: "person@example.test" }, tx);
  });

  it("does not touch persistence when instance registration is disabled", async () => {
    mocks.registrationEnabled.mockResolvedValue(false);
    await expect(signUpWithPassword({ name: "Person", email: "person@example.test", password: "new-password" }))
      .resolves.toEqual({ ok: false, error: "New account creation is currently unavailable." });
    expect(mocks.userFind).not.toHaveBeenCalled();
  });

  it("keeps resend behavior generic for an unknown account", async () => {
    await expect(resendEmailVerification({ email: "missing@example.test" }))
      .resolves.toEqual({ ok: true, data: { sent: true } });
    expect(mocks.issueVerification).not.toHaveBeenCalled();
  });

  it("uses a verification-specific rate limit for resend requests", async () => {
    await resendEmailVerification({ email: "missing@example.test" });
    expect(mocks.mailboxLimited).toHaveBeenCalledWith("emailVerification", "missing@example.test");
    // Nothing was sent, so the mailbox's budget is untouched.
    expect(mocks.recordMailbox).not.toHaveBeenCalled();
  });

  it("counts the mailbox's resend budget only when a link was actually queued", async () => {
    mocks.userFind.mockResolvedValue({ id: "user_1", email: "person@example.test", emailVerified: null, passwordHash: "hash" });
    await expect(resendEmailVerification({ email: "person@example.test" })).resolves.toEqual({ ok: true, data: { sent: true } });
    expect(mocks.recordMailbox).toHaveBeenCalledExactlyOnceWith("emailVerification", "person@example.test");
    // Three links still live: nothing new is queued, nothing is counted, and the answer is the same.
    mocks.recordMailbox.mockClear();
    mocks.issueVerification.mockResolvedValue(false);
    await expect(resendEmailVerification({ email: "person@example.test" })).resolves.toEqual({ ok: true, data: { sent: true } });
    expect(mocks.recordMailbox).not.toHaveBeenCalled();
    // Over the budget: the same answer, and no link.
    mocks.issueVerification.mockClear();
    mocks.mailboxLimited.mockResolvedValue(true);
    await expect(resendEmailVerification({ email: "person@example.test" })).resolves.toEqual({ ok: true, data: { sent: true } });
    expect(mocks.issueVerification).not.toHaveBeenCalled();
  });

  it("limits sign-up and resend per mailbox, however the address is tagged", async () => {
    mocks.userFind.mockResolvedValue({ id: "existing_user", passwordHash: "hash" });
    // The account keeps the address as typed; only the limit key drops the tag.
    await expect(signUpWithPassword({ name: "Person", email: "Person+one@Example.test", password: "new-password" }))
      .resolves.toEqual({ ok: true, data: { email: "person+one@example.test" } });
    expect(mocks.rateLimit).toHaveBeenCalledWith("signup", "person@example.test");
    await resendEmailVerification({ email: "person+two@example.test" });
    expect(mocks.mailboxLimited).toHaveBeenCalledWith("emailVerification", "person@example.test");
  });
});
