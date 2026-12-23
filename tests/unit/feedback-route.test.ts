import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ limit: vi.fn(), submit: vi.fn(), session: vi.fn(), bearer: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: mocks.session }));
vi.mock("@/lib/mobileAuth", () => ({ optionalMobileUser: mocks.bearer }));
vi.mock("@/lib/rateLimit", () => ({ getClientIpFromHeaders: () => "203.0.113.4", checkRateLimitById: mocks.limit }));
vi.mock("@/lib/feedback", () => ({ submitFeedback: mocks.submit }));
vi.mock("@/lib/apiMonitor", () => ({ withApiMonitoring: (_label: string, handler: unknown) => handler }));

import { POST } from "@/app/api/feedback/route";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.limit.mockResolvedValue(true);
  mocks.submit.mockResolvedValue({ ok: true, data: { certificateToken: "secret-capability" } });
  mocks.session.mockResolvedValue(null);
  mocks.bearer.mockResolvedValue(null);
});

const post = (headers: Record<string, string> = {}) => POST(new Request("https://events.example.test/api/feedback", {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ orgSlug: "org", eventSlug: "event", answers: {} }),
}));

describe("feedback HTTP boundary", () => {
  it("marks certificate-bearing responses no-store and rate limits a hashed email subject", async () => {
    const response = await POST(new Request("https://events.example.test/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgSlug: "org", eventSlug: "event", email: " Person@Example.Test ", answers: {} }),
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.limit).toHaveBeenCalledWith("feedback", expect.stringMatching(/^email:[a-f0-9]{32}$/));
  });

  it("passes the caller's identity (website session, else mobile bearer, else nobody) to the audience check", async () => {
    await post();
    expect(mocks.submit).toHaveBeenLastCalledWith(expect.anything(), { viewerUserId: null });

    mocks.bearer.mockResolvedValue({ userId: "user_app", sessionId: "session_1" });
    await post({ authorization: "Bearer token" });
    expect(mocks.submit).toHaveBeenLastCalledWith(expect.anything(), { viewerUserId: "user_app" });

    mocks.session.mockResolvedValue({ user: { id: "user_web" } });
    await post();
    expect(mocks.submit).toHaveBeenLastCalledWith(expect.anything(), { viewerUserId: "user_web" });
  });

  it("answers a refused audience with the same 400 as a closed form", async () => {
    mocks.submit.mockResolvedValue({ ok: false, error: "Feedback is not open for this event." });
    const response = await post();
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "Feedback is not open for this event." });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects oversized bodies before parsing or submission", async () => {
    const response = await POST(new Request("https://events.example.test/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(129 * 1024) },
      body: "{}",
    }));
    expect(response.status).toBe(413);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});
