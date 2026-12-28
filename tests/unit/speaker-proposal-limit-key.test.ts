import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), rateLimit: vi.fn(), submit: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimit }));
vi.mock("@/lib/core/speakerCalls", () => ({ submitSpeakerProposal: mocks.submit, updateSpeakerProposal: vi.fn(), withdrawSpeakerProposal: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { submitProposalAction } from "@/app/actions/speaker-proposals";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue(null);
  mocks.rateLimit.mockResolvedValue(false);
  mocks.submit.mockResolvedValue({ ok: false, error: "Invalid input." });
});

describe("speaker proposal limit key", () => {
  it("limits a guest's proposals per mailbox, however the address is tagged", async () => {
    const input = { email: "Robin+Talk2@Example.test" };
    await submitProposalAction(input);
    expect(mocks.rateLimit).toHaveBeenCalledWith("proposalSubmit", "robin@example.test");
    // The proposal itself keeps the address as typed.
    expect(mocks.submit).toHaveBeenCalledWith(input, { userId: null });
  });

  it("limits a signed-in speaker per account, and a request without an email per address only", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    await submitProposalAction({ email: "robin+talk@example.test" });
    expect(mocks.rateLimit).toHaveBeenCalledWith("proposalSubmit", "user_1");
    mocks.auth.mockResolvedValue(null);
    await submitProposalAction({});
    expect(mocks.rateLimit).toHaveBeenLastCalledWith("proposalSubmit", undefined);
  });
});
