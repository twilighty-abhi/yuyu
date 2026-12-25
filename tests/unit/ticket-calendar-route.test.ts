import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ limit: vi.fn(), load: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimitById: mocks.limit, getClientIpFromHeaders: () => "203.0.113.9" }));
vi.mock("@/lib/calendarFeeds", () => ({ loadTicketCalendar: mocks.load }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: async () => "https://events.example.test" }));

import { GET } from "@/app/api/ticket/[token]/calendar/route";

const call = () => GET(new Request("https://events.example.test/api/ticket/t/calendar"), { params: Promise.resolve({ token: "t" }) } as never);

beforeEach(() => vi.resetAllMocks());

describe("ticket calendar download", () => {
  it("checks the per-address ticket bucket before looking the token up", async () => {
    mocks.limit.mockResolvedValue(false);
    const response = await call();
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.limit).toHaveBeenCalledWith("ticketDownload", "ip:203.0.113.9");
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("answers an unknown token with the shared empty 404 when within the limit", async () => {
    mocks.limit.mockResolvedValue(true);
    mocks.load.mockResolvedValue(null);
    const response = await call();
    expect(response.status).toBe(404);
    expect(mocks.load).toHaveBeenCalledWith("t", "https://events.example.test");
  });
});
