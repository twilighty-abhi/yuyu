import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  submitRsvp: vi.fn(),
  submitFeedback: vi.fn(),
  claimCertificate: vi.fn(),
  limit: vi.fn(),
  eventFind: vi.fn(),
  reportOpsAlert: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/rsvpCore", () => ({ submitRsvpCore: mocks.submitRsvp }));
vi.mock("@/lib/feedback", () => ({ submitFeedback: mocks.submitFeedback, claimFeedbackCertificate: mocks.claimCertificate }));
vi.mock("@/lib/rateLimit", () => ({ getClientIpFromHeaders: () => "203.0.113.7", checkRateLimitById: mocks.limit, checkRegistrationRateLimit: mocks.limit, registrationRateLimit: async (...args: unknown[]) => ((await mocks.limit(...args)) ? { ok: true } : { ok: false, window: "minute", message: "Too many registration attempts. Please try again shortly.", retryAfterSeconds: 60 }), hasRateLimitRoom: mocks.limit, recordRateLimitHit: vi.fn(), recordGuestConfirmation: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { event: { findFirst: mocks.eventFind } } }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: mocks.reportOpsAlert, sanitizeAlertPath: (path: string) => path }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { POST as rsvpPost } from "@/app/api/rsvp/route";
import { POST as feedbackPost } from "@/app/api/feedback/route";
import { POST as stationPost } from "@/app/api/check-in/station/route";
import { POST as clientErrorPost } from "@/app/api/client-errors/route";
import { POST as certificateClaimPost } from "@/app/api/feedback/certificate/claim/route";
import { readBoundedJson, readBoundedText } from "@/lib/boundedBody";
import { readJsonBody } from "@/lib/mobile/http";

const KIB = 1024;
const json = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

function post(path: string, body: BodyInit, headers: Record<string, string> = json) {
  return new Request(`https://events.example.test${path}`, { method: "POST", headers, body, duplex: "half" } as RequestInit);
}

/** A body sent in chunks with no Content-Length; `pulled` counts the chunks the reader asked for. */
function chunked(chunkBytes: number, chunks: number) {
  const state = { pulled: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= chunks) return controller.close();
      state.pulled += 1;
      controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
    },
  }, { highWaterMark: 0 });
  return { stream, state };
}

/** A registration body of roughly `bytes` bytes. */
function registration(bytes: number) {
  return JSON.stringify({ orgSlug: "org", eventSlug: "event", name: "Ada", guestEmail: "ada@example.test", answers: { story: "a".repeat(bytes) } });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.limit.mockResolvedValue(true);
  mocks.auth.mockResolvedValue(null);
  mocks.submitRsvp.mockResolvedValue({ ok: true, data: { status: "CONFIRMED", ticketToken: "ticket-token-1", teamId: null } });
  mocks.submitFeedback.mockResolvedValue({ ok: true, data: { certificateToken: null } });
  mocks.claimCertificate.mockResolvedValue({ ok: false, error: "This link is no longer valid." });
  mocks.eventFind.mockResolvedValue(null);
});

describe("readBoundedText / readBoundedJson", () => {
  it("refuses a declared length above the limit without reading the body", async () => {
    const { stream, state } = chunked(KIB, 4);
    const result = await readBoundedText(post("/x", stream, { "content-length": String(64 * KIB + 1) }), 64 * KIB);
    expect(result).toEqual({ tooLarge: true });
    expect(state.pulled).toBe(0);
  });

  it("stops reading an undeclared body as soon as it passes the limit", async () => {
    const { stream, state } = chunked(KIB, 4096); // 4 MiB if read to the end
    const result = await readBoundedText(post("/x", stream, {}), 8 * KIB);
    expect(result).toEqual({ tooLarge: true });
    expect(state.pulled).toBeLessThanOrEqual(10);
  });

  it("does not trust a Content-Length that understates the body", async () => {
    expect(await readBoundedText(post("/x", "x".repeat(2000), { "content-length": "10" }), 1000)).toEqual({ tooLarge: true });
  });

  it("counts bytes, not characters, and accepts a body of exactly the limit", async () => {
    expect(await readBoundedText(post("/x", "é".repeat(500), {}), 1000)).toEqual({ text: "é".repeat(500) });
    expect(await readBoundedText(post("/x", "é".repeat(501), {}), 1000)).toEqual({ tooLarge: true });
    expect(await readBoundedText(new Request("https://events.example.test/x", { method: "POST" }), 10)).toEqual({ text: "" });
  });

  it("parses JSON and reports empty or malformed bodies as invalid", async () => {
    expect(await readBoundedJson(post("/x", "{\"a\":[1,2]}"), 100)).toEqual({ value: { a: [1, 2] } });
    expect(await readBoundedJson(post("/x", "{"), 100)).toEqual({ invalid: true });
    expect(await readBoundedJson(new Request("https://events.example.test/x", { method: "POST" }), 100)).toEqual({ invalid: true });
    expect(await readBoundedJson(post("/x", "x".repeat(101)), 100)).toEqual({ tooLarge: true });
  });
});

describe("POST /api/rsvp body cap (256 KiB)", () => {
  it("refuses a multi-megabyte body with 413 before parsing, rate limiting or RSVP work", async () => {
    const big = registration(1024 * KIB);
    const declared = await rsvpPost(post("/api/rsvp", big, { ...json, "content-length": String(Buffer.byteLength(big)) }));
    expect(declared.status).toBe(413);
    expect(declared.headers.get("cache-control")).toBe("no-store");
    await expect(declared.json()).resolves.toEqual({ ok: false, error: "Registration request is too large." });

    const { stream, state } = chunked(16 * KIB, 256); // 4 MiB, no Content-Length
    const undeclared = await rsvpPost(post("/api/rsvp", stream));
    expect(undeclared.status).toBe(413);
    expect(state.pulled).toBeLessThanOrEqual(18);

    expect(mocks.limit).not.toHaveBeenCalled();
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.submitRsvp).not.toHaveBeenCalled();
  });

  it("still accepts a registration with long answers", async () => {
    const body = registration(200 * KIB);
    const response = await rsvpPost(post("/api/rsvp", body, { ...json, "content-length": String(Buffer.byteLength(body)) }));
    expect(response.status).toBe(200);
    expect(mocks.submitRsvp).toHaveBeenCalledTimes(1);
  });

  it("keeps answering malformed JSON with 400", async () => {
    const response = await rsvpPost(post("/api/rsvp", "{"));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "Invalid JSON." });
  });
});

describe("other public JSON handlers", () => {
  it("POST /api/check-in/station refuses a body over 64 KiB before any lookup", async () => {
    const body = JSON.stringify({ organisationSlug: "org", eventSlug: "event", action: "unlock", pin: "12345678", padding: "x".repeat(80 * KIB) });
    const response = await stationPost(post("/api/check-in/station", body));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "Request is too large." });
    expect(mocks.eventFind).not.toHaveBeenCalled();
    // A normal request still reaches the lookup; malformed JSON is still a 400.
    await stationPost(post("/api/check-in/station", JSON.stringify({ organisationSlug: "org", eventSlug: "event", action: "unlock", pin: "12345678" })));
    expect(mocks.eventFind).toHaveBeenCalledTimes(1);
    expect((await stationPost(post("/api/check-in/station", "{"))).status).toBe(400);
  });

  it("POST /api/feedback keeps its 128 KiB cap through the shared reader", async () => {
    const { stream } = chunked(16 * KIB, 64);
    expect((await feedbackPost(post("/api/feedback", stream))).status).toBe(413);
    expect((await feedbackPost(post("/api/feedback", "{}", { ...json, "content-length": String(129 * KIB) }))).status).toBe(413);
    expect(mocks.submitFeedback).not.toHaveBeenCalled();
    expect((await feedbackPost(post("/api/feedback", JSON.stringify({ orgSlug: "org", eventSlug: "event", answers: {} })))).status).toBe(200);
    expect((await feedbackPost(post("/api/feedback", "nope"))).status).toBe(400);
  });

  it("POST /api/feedback/certificate/claim stops reading an undeclared body past 2 KiB", async () => {
    const { stream, state } = chunked(KIB, 4096); // 4 MiB if read to the end
    const response = await certificateClaimPost(post("/api/feedback/certificate/claim", stream));
    expect(response.status).toBe(400);
    expect(state.pulled).toBeLessThanOrEqual(4);
    expect((await certificateClaimPost(post("/api/feedback/certificate/claim", "{}", { ...json, "content-length": String(4 * KIB) }))).status).toBe(400);
    expect(mocks.claimCertificate).not.toHaveBeenCalled();
    // A claim that fits is passed on; malformed JSON reaches the claim check as nothing.
    await certificateClaimPost(post("/api/feedback/certificate/claim", JSON.stringify({ claim: "signed.claim" })));
    expect(mocks.claimCertificate).toHaveBeenLastCalledWith("signed.claim");
    await certificateClaimPost(post("/api/feedback/certificate/claim", "{"));
    expect(mocks.claimCertificate).toHaveBeenLastCalledWith(null);
  });

  it("POST /api/client-errors stops reading an undeclared oversized report", async () => {
    const { stream, state } = chunked(KIB, 4096);
    const response = await clientErrorPost(post("/api/client-errors", stream));
    expect(response.status).toBe(204);
    expect(state.pulled).toBeLessThanOrEqual(6);
    expect(mocks.reportOpsAlert).not.toHaveBeenCalled();
    // A browser's same-origin fetch also sends its Origin (the route requires it).
    const origin = process.env.NEXT_PUBLIC_BASE_URL ? new URL(process.env.NEXT_PUBLIC_BASE_URL).origin : "https://events.example.test";
    await clientErrorPost(post("/api/client-errors", JSON.stringify({ boundary: "route", message: "boom" }), { ...json, origin }));
    expect(mocks.reportOpsAlert).toHaveBeenCalledTimes(1);
  });

  it("the mobile API reader keeps its answers and no longer buffers an oversized undeclared body", async () => {
    const { stream, state } = chunked(KIB, 4096);
    const tooLarge = await readJsonBody(post("/api/mobile/v1/auth/login", stream, {}), 16 * KIB);
    expect("response" in tooLarge && tooLarge.response.status).toBe(400);
    expect("response" in tooLarge && (await tooLarge.response.json())).toEqual({ ok: false, error: { code: "INVALID_REQUEST", message: "Request is too large." } });
    expect(state.pulled).toBeLessThanOrEqual(18);
    expect(await readJsonBody(post("/x", "  ", {}))).toEqual({ value: {} });
    expect(await readJsonBody(post("/x", "{\"email\":\"a@example.test\"}", {}))).toEqual({ value: { email: "a@example.test" } });
    const invalid = await readJsonBody(post("/x", "{", {}));
    expect("response" in invalid && (await invalid.response.json())).toEqual({ ok: false, error: { code: "INVALID_REQUEST", message: "Invalid JSON." } });
  });
});
