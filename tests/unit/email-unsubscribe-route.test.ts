import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ unsubscribe: vi.fn(), rateLimit: vi.fn() }));

vi.mock("@/lib/core/emailPreferences", () => ({ unsubscribeWithToken: mocks.unsubscribe }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimitById: mocks.rateLimit, getClientIpFromHeaders: () => "203.0.113.7" }));

import { GET, POST } from "@/app/api/email/unsubscribe/route";

/*
 * POST /api/email/unsubscribe (RFC 8058 one-click) and its GET forwarder
 * (docs/EMAIL_PREFERENCES.md): no login, rate limited, the same answer for
 * every valid token, one answer for everything else, and GET never changes
 * anything.
 */

const TOKEN = `u1.${"A".repeat(120)}`;
const OTHER_TOKEN = `u1.${"B".repeat(150)}`;
const BASE = "https://events.example.test";

function post(path: string, init: { body?: string; type?: string } = {}) {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: init.type ? { "content-type": init.type } : {},
    body: init.body,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", BASE);
  mocks.rateLimit.mockResolvedValue(true);
  mocks.unsubscribe.mockResolvedValue({ ok: true, endedFollow: false });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/email/unsubscribe", () => {
  it("unsubscribes with the token from the List-Unsubscribe address and the one-click body", async () => {
    const response = await POST(post(`/api/email/unsubscribe?token=${TOKEN}`, { body: "List-Unsubscribe=One-Click", type: "application/x-www-form-urlencoded" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, message: expect.stringContaining("unsubscribed") });
    expect(mocks.unsubscribe).toHaveBeenCalledWith(TOKEN);
    expect(mocks.rateLimit).toHaveBeenCalledWith("emailUnsubscribe", "ip:203.0.113.7", { memoryWhenUnavailable: true });
  });

  it("accepts the token from a form field or JSON body", async () => {
    expect((await POST(post("/api/email/unsubscribe", { body: `token=${TOKEN}`, type: "application/x-www-form-urlencoded" }))).status).toBe(200);
    expect((await POST(post("/api/email/unsubscribe", { body: JSON.stringify({ token: OTHER_TOKEN }), type: "application/json" }))).status).toBe(200);
    expect(mocks.unsubscribe.mock.calls).toEqual([[TOKEN], [OTHER_TOKEN]]);
  });

  it("answers the same for every valid token, whatever it changed", async () => {
    const first = await POST(post(`/api/email/unsubscribe?token=${TOKEN}`));
    const second = await POST(post(`/api/email/unsubscribe?token=${OTHER_TOKEN}`));
    expect(await first.text()).toBe(await second.text());
  });

  it("says an organisation-announcements unsubscribe also ends the follow", async () => {
    mocks.unsubscribe.mockResolvedValue({ ok: true, endedFollow: true });
    const body = await (await POST(post(`/api/email/unsubscribe?token=${TOKEN}`))).json();
    expect(body).toEqual({ ok: true, message: expect.stringContaining("no longer follow") });
    expect(body.message).not.toContain("from the link in the email");
  });

  it("refuses a missing, malformed or unknown token with one answer, before or after decrypting", async () => {
    const malformed = await POST(post("/api/email/unsubscribe?token=not-a-token"));
    const missing = await POST(post("/api/email/unsubscribe", { body: "List-Unsubscribe=One-Click", type: "application/x-www-form-urlencoded" }));
    const badJson = await POST(post("/api/email/unsubscribe", { body: "{", type: "application/json" }));
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
    mocks.unsubscribe.mockResolvedValue({ ok: false });
    const unknown = await POST(post(`/api/email/unsubscribe?token=${TOKEN}`));
    const bodies = await Promise.all([malformed, missing, badJson, unknown].map(async (response) => {
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return response.text();
    }));
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).not.toContain(TOKEN);
  });

  it("refuses an oversized body without reading it", async () => {
    const response = await POST(post("/api/email/unsubscribe", { body: `token=${TOKEN}&pad=${"x".repeat(5000)}`, type: "application/x-www-form-urlencoded" }));
    expect(response.status).toBe(400);
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
  });

  it("is rate limited per client address before the token is read", async () => {
    mocks.rateLimit.mockResolvedValue(false);
    const response = await POST(post(`/api/email/unsubscribe?token=${TOKEN}`));
    expect(response.status).toBe(429);
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
  });
});

describe("GET /api/email/unsubscribe", () => {
  it("forwards to the preferences page and changes nothing (link scanners open links)", async () => {
    const response = await GET(new Request(`${BASE}/api/email/unsubscribe?token=${TOKEN}`));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${BASE}/email/preferences/${TOKEN}`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.unsubscribe).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
  });

  it("uses the configured public address, never the request's host", async () => {
    const response = await GET(new Request(`http://internal.invalid:3000/api/email/unsubscribe?token=${TOKEN}`));
    expect(response.headers.get("location")).toBe(`${BASE}/email/preferences/${TOKEN}`);
  });

  it("refuses a malformed token", async () => {
    const response = await GET(new Request(`${BASE}/api/email/unsubscribe?token=%3Cscript%3E`));
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });
});
