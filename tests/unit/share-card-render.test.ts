import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ limit: vi.fn(), render: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/rateLimit", () => ({ getClientIpFromHeaders: () => "198.51.100.7", checkRateLimitById: mocks.limit }));
vi.mock("@/lib/instanceBrandingSettings", () => ({ getInstanceBranding: async () => ({ name: "Yuyu", custom: false, customName: false, logo: null, homePath: null }) }));
vi.mock("@/lib/og/shareCard", () => ({ SHARE_CARD_SIZE: { width: 1200, height: 630 }, ShareCard: async () => null }));
vi.mock("next/og", () => ({
  ImageResponse: class {
    constructor() { mocks.render(); }
    async arrayBuffer() { return new TextEncoder().encode("png-bytes").buffer; }
  },
}));

import { clearRenderCaches } from "@/lib/imageWork";
import { shareCardResponse } from "@/lib/og/render";

beforeEach(() => {
  vi.clearAllMocks();
  clearRenderCaches();
  mocks.limit.mockResolvedValue(true);
});

describe("share card images", () => {
  const card = { title: "Meetup", detail: "Acme · 1 January 2030", showRegister: true };

  it("renders a card once and serves repeats from the cache without counting them", async () => {
    const first = await shareCardResponse(card);
    const second = await shareCardResponse(card);
    expect(first.headers.get("content-type")).toBe("image/png");
    expect(await second.text()).toBe("png-bytes");
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(mocks.limit).toHaveBeenCalledTimes(1);
    expect(mocks.limit).toHaveBeenCalledWith("ogImage", "ip:198.51.100.7");
  });

  it("refuses a render over the per-address limit", async () => {
    mocks.limit.mockResolvedValue(false);
    const response = await shareCardResponse({ ...card, title: "Another" });
    expect(response.status).toBe(429);
    expect(mocks.render).not.toHaveBeenCalled();
  });
});
