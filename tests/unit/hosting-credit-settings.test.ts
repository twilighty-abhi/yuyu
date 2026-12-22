import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findSetting: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { instanceSetting: { findUnique: mocks.findSetting } } }));

import { getHostingCredit, invalidateHostingCredit } from "@/lib/hostingCreditSettings";
import { DEFAULT_HOSTING_CREDIT } from "@/lib/hostingCredit";

const saved = { hostingCreditEnabled: true, hostingCreditName: "Example Cloud", hostingCreditUrl: "https://cloud.example.org", hostingCreditDescription: null, hostingCreditShowLogo: true };

beforeEach(() => {
  vi.clearAllMocks();
  invalidateHostingCredit();
});

describe("getHostingCredit", () => {
  it("reads only the hosting credit columns and caches the result until invalidated", async () => {
    mocks.findSetting.mockResolvedValue(saved);
    expect(await getHostingCredit()).toMatchObject({ enabled: true, name: "Example Cloud", url: "https://cloud.example.org/" });
    await getHostingCredit();
    expect(mocks.findSetting).toHaveBeenCalledTimes(1);
    expect(Object.keys(mocks.findSetting.mock.calls[0]![0].select).every((key) => key.startsWith("hostingCredit"))).toBe(true);

    mocks.findSetting.mockResolvedValue({ ...saved, hostingCreditEnabled: false });
    invalidateHostingCredit();
    expect(await getHostingCredit()).toEqual({ enabled: false });
    expect(mocks.findSetting).toHaveBeenCalledTimes(2);
  });

  it("falls back to the default credit when the database cannot be read, and never throws", async () => {
    mocks.findSetting.mockRejectedValue(new Error("connection refused"));
    expect(await getHostingCredit()).toMatchObject({ enabled: true, name: DEFAULT_HOSTING_CREDIT.name, url: DEFAULT_HOSTING_CREDIT.url });
  });

  it("keeps the last known credit when a later read fails", async () => {
    mocks.findSetting.mockResolvedValueOnce({ ...saved, hostingCreditEnabled: false });
    expect(await getHostingCredit()).toEqual({ enabled: false });
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(61_000);
      mocks.findSetting.mockRejectedValueOnce(new Error("connection refused"));
      expect(await getHostingCredit()).toEqual({ enabled: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
