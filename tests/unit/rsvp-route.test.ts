import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), submit: vi.fn(), limit: vi.fn(), record: vi.fn() }));
// The sign-up limits themselves are covered in tests/unit/registration-rate-limit.test.ts.
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/rsvpCore", () => ({ submitRsvpCore: mocks.submit }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({
  getClientIpFromHeaders: () => "203.0.113.7",
  registrationRateLimit: mocks.limit,
  recordGuestConfirmation: mocks.record,
}));

import { POST } from "@/app/api/rsvp/route";

beforeEach(() => {
  vi.clearAllMocks(); mocks.limit.mockResolvedValue({ ok: true }); mocks.auth.mockResolvedValue(null); mocks.submit.mockResolvedValue({ ok: true, data: { status: "CONFIRMED", ticketToken: "ticket-token-1", teamId: "team_1" } });
});

describe("public RSVP route", () => {
  it("counts the guest's mailbox only when the core queued an email, with the same answer either way", async () => {
    const answers = (result: unknown, queuedEmail: boolean) => mocks.submit.mockImplementation(async (_input: unknown, opts: { emailReport?: { queuedEmail: boolean } }) => {
      if (opts.emailReport) opts.emailReport.queuedEmail = queuedEmail;
      return result;
    });
    const accepted = { ok: true, data: { status: "CONFIRMED", ticketToken: "ticket-token-1", teamId: null } };
    const post = () => POST(new Request("https://events.example.test/api/rsvp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgSlug: "org", eventSlug: "event", guestEmail: " Guest+One@Example.Test ", name: "Guest" }),
    }));
    answers(accepted, true);
    const first = await (await post()).json();
    expect(JSON.stringify(first)).not.toMatch(/queuedEmail|emailReport/);
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith("guest+one@example.test");
    mocks.record.mockClear();
    // A repeat that sent nothing (already registered, notice sent in the last 15 minutes).
    answers(accepted, false);
    expect(await (await post()).json()).toEqual(first);
    // A refusal by the core.
    answers({ ok: false, error: "Registration is closed for this event." }, false);
    expect((await post()).status).toBe(400);
    // A signed-in sign-up is never counted.
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    answers(accepted, true);
    await post();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("applies the per-address and per-email sign-up limits before RSVP work", async () => {
    mocks.limit.mockResolvedValue({ ok: false, window: "minute", message: "Too many registration attempts. Please try again shortly.", retryAfterSeconds: 60 });
    const request = () => POST(new Request("https://events.example.test/api/rsvp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgSlug: "org", eventSlug: "event", guestEmail: " Guest@Example.Test ", name: "Guest" }),
    }));
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    // The daily cap per address says so, with the time left in its window.
    mocks.limit.mockResolvedValue({ ok: false, window: "day", message: "Too many registrations from this network today.", retryAfterSeconds: 40_000 });
    const daily = await request();
    expect(daily.status).toBe(429);
    expect(daily.headers.get("retry-after")).toBe("40000");
    await expect(daily.json()).resolves.toMatchObject({ error: "Too many registrations from this network today." });
    // One place: no children in the request (each child would count as another).
    expect(mocks.limit).toHaveBeenCalledWith("203.0.113.7", "guest@example.test", 1);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("passes a parsed team intent to the core and registers solo without one", async () => {
    const post = (body: unknown) => POST(new Request("https://events.example.test/api/rsvp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    await post({ orgSlug: "org", eventSlug: "event", guestEmail: "a@example.test", name: "Ada", team: { mode: "create", name: "  Byte   Club " } });
    expect(mocks.submit).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ userId: null, team: { mode: "create", name: "Byte Club" } }));
    await post({ orgSlug: "org", eventSlug: "event", guestEmail: "a@example.test", name: "Ada" });
    expect(mocks.submit).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ userId: null, team: undefined }));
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

  it("returns the outcome only, never the registration total, and a guest's ticket only by email", async () => {
    const post = () => POST(new Request("https://events.example.test/api/rsvp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgSlug: "org", eventSlug: "event", guestEmail: "a@example.test", name: "Ada" }),
    }));
    mocks.submit.mockResolvedValue({ ok: true, data: { count: 7, status: "CONFIRMED", ticketToken: "ticket-token-1", teamId: "team_1" } });
    const guest = await post();
    expect(guest.status).toBe(200);
    expect(guest.headers.get("cache-control")).toBe("no-store");
    // A guest: neither the ticket (it is emailed) nor the team id, so the answer
    // is the same for a new address, a registered one and an account's.
    await expect(guest.json()).resolves.toEqual({ ok: true, data: { status: "CONFIRMED", ticketToken: null, teamId: null } });
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    const member = await post();
    await expect(member.json()).resolves.toEqual({ ok: true, data: { status: "CONFIRMED", ticketToken: "ticket-token-1", teamId: "team_1" } });
  });
});
