import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), submit: vi.fn(), limit: vi.fn() }));
// The sign-up limits themselves are covered in tests/unit/registration-rate-limit.test.ts.
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/rsvpCore", () => ({ submitRsvpCore: mocks.submit }));
vi.mock("@/lib/rateLimit", () => ({
  getClientIpFromHeaders: () => "203.0.113.7",
  checkRegistrationRateLimit: mocks.limit,
}));

import { POST } from "@/app/api/rsvp/route";

beforeEach(() => {
  vi.clearAllMocks(); mocks.limit.mockResolvedValue(true); mocks.auth.mockResolvedValue(null); mocks.submit.mockResolvedValue({ ok: true, data: { count: 1 } });
});

describe("public RSVP route", () => {
  it("applies the per-address and per-email sign-up limits before RSVP work", async () => {
    mocks.limit.mockResolvedValue(false);
    const response = await POST(new Request("https://events.example.test/api/rsvp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgSlug: "org", eventSlug: "event", guestEmail: " Guest@Example.Test ", name: "Guest" }),
    }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(mocks.limit).toHaveBeenCalledWith("203.0.113.7", "guest@example.test");
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("passes a parsed team intent to the core and registers solo without one", async () => {
    const post = (body: unknown) => POST(new Request("https://events.example.test/api/rsvp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    await post({ orgSlug: "org", eventSlug: "event", guestEmail: "a@example.test", name: "Ada", team: { mode: "create", name: "  Byte   Club " } });
    expect(mocks.submit).toHaveBeenLastCalledWith(expect.anything(), { userId: null, team: { mode: "create", name: "Byte Club" } });
    await post({ orgSlug: "org", eventSlug: "event", guestEmail: "a@example.test", name: "Ada" });
    expect(mocks.submit).toHaveBeenLastCalledWith(expect.anything(), { userId: null, team: undefined });
  });

  it("refuses a malformed team intent before any RSVP work", async () => {
    const response = await POST(new Request("https://events.example.test/api/rsvp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgSlug: "org", eventSlug: "event", guestEmail: "a@example.test", name: "Ada", team: { mode: "join", joinToken: "../x" } }),
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: "Invalid link" });
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});
