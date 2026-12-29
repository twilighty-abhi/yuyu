import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  verificationToken: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
}));
const enqueueMock = vi.hoisted(() => vi.fn());
const compareMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/outbox", () => ({ enqueueEmailVerification: enqueueMock }));
vi.mock("bcryptjs", () => ({ default: { compare: compareMock } }));

import { issueEmailVerification, verifyEmail } from "@/lib/emailVerification";

const tx = {
  $queryRaw: vi.fn(),
  verificationToken: {
    deleteMany: vi.fn(),
    create: vi.fn(),
    count: vi.fn(),
  },
  user: { update: vi.fn(), findUnique: vi.fn() },
};

const liveLink = () => ({ identifier: "email-verification:user_1", expires: new Date(Date.now() + 60_000) });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_BASE_URL = "http://localhost:3000";
  tx.verificationToken.deleteMany.mockResolvedValue({ count: 1 });
  tx.verificationToken.create.mockResolvedValue({});
  tx.verificationToken.count.mockResolvedValue(0);
  tx.user.update.mockResolvedValue({});
  tx.user.findUnique.mockResolvedValue({ passwordHash: "stored-hash" });
  prismaMock.verificationToken.findUnique.mockResolvedValue(liveLink());
  prismaMock.user.findUnique.mockResolvedValue({ passwordHash: "stored-hash" });
  prismaMock.$transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
  compareMock.mockResolvedValue(true);
  enqueueMock.mockResolvedValue({});
});

describe("email verification", () => {
  it("stores only a hash and queues a one-time verification link", async () => {
    await expect(issueEmailVerification({ id: "user_1", email: "person@example.com" }, tx as never)).resolves.toBe(true);

    // Only expired links are removed: a new request never kills a live one.
    expect(tx.verificationToken.deleteMany).toHaveBeenCalledWith({
      where: { identifier: "email-verification:user_1", expires: { lte: expect.any(Date) } },
    });
    expect(tx.verificationToken.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        identifier: "email-verification:user_1",
        token: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    });
    expect(enqueueMock).toHaveBeenCalledWith(tx, expect.objectContaining({
      to: "person@example.com",
      verificationUrl: expect.stringMatching(/^http:\/\/localhost:3000\/verify-email\?token=[a-f0-9]{64}$/),
    }));
  });

  it("keeps earlier live links and sends nothing new while three are live", async () => {
    tx.verificationToken.count.mockResolvedValue(2);
    await expect(issueEmailVerification({ id: "user_1", email: "person@example.com" }, tx as never)).resolves.toBe(true);
    expect(tx.verificationToken.create).toHaveBeenCalledOnce();
    vi.clearAllMocks();
    tx.verificationToken.count.mockResolvedValue(3);
    await expect(issueEmailVerification({ id: "user_1", email: "person@example.com" }, tx as never)).resolves.toBe(false);
    expect(tx.verificationToken.create).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
    expect(tx.verificationToken.deleteMany).not.toHaveBeenCalledWith({ where: { identifier: "email-verification:user_1" } });
  });

  it("atomically consumes a valid token and marks the user verified", async () => {
    await expect(verifyEmail("a".repeat(64), "the-account-password")).resolves.toBe("verified");
    expect(compareMock).toHaveBeenCalledWith("the-account-password", "stored-hash");
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: "user_1" },
      data: { emailVerified: expect.any(Date) },
    });
    expect(tx.verificationToken.deleteMany).toHaveBeenCalledTimes(2);
  });

  it("rejects expired links without changing the user", async () => {
    prismaMock.verificationToken.findUnique.mockResolvedValue({ identifier: "email-verification:user_1", expires: new Date(Date.now() - 1) });

    await expect(verifyEmail("a".repeat(64), "the-account-password")).resolves.toBe("invalid");
    expect(compareMock).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it("does not activate the account or consume the link for a wrong password", async () => {
    compareMock.mockResolvedValue(false);

    await expect(verifyEmail("a".repeat(64), "someone-elses-guess")).resolves.toBe("wrong_password");
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(tx.verificationToken.deleteMany).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it("refuses a link for an account without a password", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ passwordHash: null });

    await expect(verifyEmail("a".repeat(64), "any-password")).resolves.toBe("invalid");
    expect(compareMock).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it("refuses to activate a password that changed after it was checked", async () => {
    tx.user.findUnique.mockResolvedValue({ passwordHash: "replaced-hash" });

    await expect(verifyEmail("a".repeat(64), "the-account-password")).resolves.toBe("invalid");
    expect(tx.verificationToken.deleteMany).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it("ignores tokens that belong to another purpose", async () => {
    prismaMock.verificationToken.findUnique.mockResolvedValue({ identifier: "reset:person@example.com", expires: new Date(Date.now() + 60_000) });

    await expect(verifyEmail("a".repeat(64), "the-account-password")).resolves.toBe("invalid");
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
  });
});
