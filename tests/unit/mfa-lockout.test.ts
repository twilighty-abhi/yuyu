import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { MFA_FREE_FAILED_ATTEMPTS, MFA_MAX_DELAY_MS, mfaLockedMessage, mfaLockoutDelayMs } from "@/lib/mfaLockout";

describe("second-factor lockout schedule", () => {
  it("allows the first wrong codes without a wait", () => {
    for (let failures = 0; failures < MFA_FREE_FAILED_ATTEMPTS; failures += 1) expect(mfaLockoutDelayMs(failures)).toBe(0);
    expect(mfaLockoutDelayMs(Number.NaN)).toBe(0);
  });

  it("starts at one minute and doubles up to the 15-minute ceiling", () => {
    expect([5, 6, 7, 8, 9, 10, 500].map((failures) => mfaLockoutDelayMs(failures) / 60_000)).toEqual([1, 2, 4, 8, 15, 15, 15]);
    expect(mfaLockoutDelayMs(100_000)).toBe(MFA_MAX_DELAY_MS);
  });

  it("bounds a sustained guesser to 96 attempts a day", () => {
    expect((24 * 60 * 60_000) / MFA_MAX_DELAY_MS).toBe(96);
  });

  it("words the wait in whole minutes", () => {
    expect(mfaLockedMessage(1)).toBe("Too many incorrect codes. Try again in 1 minute.");
    expect(mfaLockedMessage(60)).toBe("Too many incorrect codes. Try again in 1 minute.");
    expect(mfaLockedMessage(61)).toBe("Too many incorrect codes. Try again in 2 minutes.");
    expect(mfaLockedMessage(900)).toBe("Too many incorrect codes. Try again in 15 minutes.");
  });
});
