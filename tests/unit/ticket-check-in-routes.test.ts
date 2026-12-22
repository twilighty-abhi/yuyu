import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  rateLimit: vi.fn(),
  clientIp: "203.0.113.7",
  unsubscribes: [] as Array<ReturnType<typeof vi.fn>>,
}));

vi.mock("@/lib/ticketCheckInEvents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ticketCheckInEvents")>();
  return {
    ...actual,
    subscribeTicketCheckedIn: (...args: Parameters<typeof actual.subscribeTicketCheckedIn>) => {
      const real = actual.subscribeTicketCheckedIn(...args);
      const spy = vi.fn(() => real());
      mocks.unsubscribes.push(spy);
      return Object.assign(spy, { ready: real.ready });
    },
  };
});

vi.mock("@/lib/db", () => ({ prisma: { rSVP: { findUnique: mocks.findUnique } } }));
vi.mock("@/lib/rateLimit", () => ({
  getClientIpFromHeaders: () => mocks.clientIp,
  checkRateLimitById: mocks.rateLimit,
}));

import { GET as getStatus } from "@/app/api/ticket/[token]/status/route";
import { GET as getEvents } from "@/app/api/ticket/[token]/events/route";
import { publishTicketCheckedIn } from "@/lib/ticketCheckInEvents";
import { MAX_OPEN_TICKET_STREAMS, MAX_STREAMS_PER_ADDRESS, MAX_STREAMS_PER_TICKET, openTicketStream, ticketStreamCounts } from "@/lib/ticketStreamRegistry";

const TOKEN = "opaque-ticket-token-123";
const CHECKED_AT = new Date("2035-01-01T10:15:00.000Z");

function call(handler: typeof getStatus, token: string, init?: RequestInit) {
  const request = new Request(`https://events.example.test/api/ticket/${token}/x`, init);
  return handler(request, { params: Promise.resolve({ token }) });
}

/** Mock both lookups: by token (initial) and by id (post-subscribe re-read). */
function ticket(checkedInAt: Date | null, reread: Date | null = checkedInAt) {
  mocks.findUnique.mockImplementation(async ({ where }: { where: { checkInToken?: string; id?: string } }) => {
    if (where.checkInToken) return where.checkInToken === TOKEN ? { id: "rsvp_1", checkedInAt } : null;
    return where.id === "rsvp_1" ? { checkedInAt: reread } : null;
  });
}

async function readUntilClosed(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return text;
    text += decoder.decode(value);
  }
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value, done } = await reader.read();
  return done ? null : new TextDecoder().decode(value);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.unsubscribes.length = 0;
  mocks.clientIp = "203.0.113.7";
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("yuyu.ticketStreams.registry")];
  vi.stubEnv("REDIS_URL", "");
  mocks.rateLimit.mockResolvedValue(true);
  ticket(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/ticket/:token/status", () => {
  it("returns 404 with an empty body for malformed tokens before any lookup", async () => {
    const response = await call(getStatus, "bad token!");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
  });

  it("returns 404 with an empty body for unknown tokens", async () => {
    const response = await call(getStatus, "unknown-token-456");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns only the check-in state with privacy headers", async () => {
    ticket(CHECKED_AT);
    const response = await call(getStatus, TOKEN);
    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual({ checkedIn: true, checkedInAt: CHECKED_AT.toISOString() });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    // Check-in state only: the RSVP's own check-in fields and its event's per-day settings, nothing else.
    const query = mocks.findUnique.mock.calls[0]![0] as { where: unknown; select: Record<string, unknown> };
    expect(query.where).toEqual({ checkInToken: TOKEN });
    // Day check-ins are read separately, and only for per-day events.
    expect(Object.keys(query.select).sort()).toEqual(["checkedInAt", "event", "id"]);
  });

  it("reports not-yet-checked-in tickets", async () => {
    const response = await call(getStatus, TOKEN);
    expect(await response.json()).toStrictEqual({ checkedIn: false, checkedInAt: null });
  });

  it("rate limits per client IP without touching the database", async () => {
    mocks.rateLimit.mockResolvedValue(false);
    const response = await call(getStatus, TOKEN);
    expect(response.status).toBe(429);
    expect(mocks.rateLimit).toHaveBeenCalledWith("ticketStatus", "ip:203.0.113.7");
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });
});

describe("GET /api/ticket/:token/events", () => {
  it("rejects malformed and unknown tokens and rate limits", async () => {
    expect((await call(getEvents, "x")).status).toBe(404);
    expect((await call(getEvents, "unknown-token-456")).status).toBe(404);
    mocks.rateLimit.mockResolvedValue(false);
    expect((await call(getEvents, TOKEN)).status).toBe(429);
    expect(mocks.rateLimit).toHaveBeenLastCalledWith("ticketEvents", "ip:203.0.113.7");
  });

  it("sends the state and closes immediately when already checked in", async () => {
    ticket(CHECKED_AT);
    const response = await call(getEvents, TOKEN);
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    expect(response.headers.get("Cache-Control")).toBe("no-store, no-transform");
    expect(response.headers.get("X-Accel-Buffering")).toBe("no");
    expect(response.headers.get("Connection")).toBe("keep-alive");
    const text = await readUntilClosed(response);
    expect(text).toBe(`event: state\ndata: ${JSON.stringify({ checkedIn: true, checkedInAt: CHECKED_AT.toISOString() })}\n\n`);
    expect(mocks.unsubscribes).toHaveLength(0);
  });

  it("sends the initial state, then checked-in on publish, then closes", async () => {
    const response = await call(getEvents, TOKEN);
    const reader = response.body!.getReader();
    expect(await readChunk(reader)).toBe(`event: state\ndata: ${JSON.stringify({ checkedIn: false, checkedInAt: null })}\n\n`);

    publishTicketCheckedIn({ rsvpId: "rsvp_2", checkedInAt: CHECKED_AT }); // someone else
    publishTicketCheckedIn({ rsvpId: "rsvp_1", checkedInAt: CHECKED_AT });
    expect(await readChunk(reader)).toBe(`event: checked-in\ndata: ${JSON.stringify({ checkedInAt: CHECKED_AT.toISOString() })}\n\n`);
    expect(await reader.read()).toEqual({ value: undefined, done: true });
    expect(mocks.unsubscribes).toHaveLength(1);
    expect(mocks.unsubscribes[0]).toHaveBeenCalled();
  });

  it("reports a check-in that commits between lookup and subscription", async () => {
    ticket(null, CHECKED_AT);
    const text = await readUntilClosed(await call(getEvents, TOKEN));
    expect(text).toBe(`event: state\ndata: ${JSON.stringify({ checkedIn: true, checkedInAt: CHECKED_AT.toISOString() })}\n\n`);
  });

  it("sends heartbeats and closes after the maximum lifetime", async () => {
    vi.useFakeTimers();
    const response = await call(getEvents, TOKEN);
    const reader = response.body!.getReader();
    await expect(readChunk(reader)).resolves.toContain("event: state");
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await readChunk(reader)).toBe(": ping\n\n");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const rest: string[] = [];
    for (let chunk = await readChunk(reader); chunk !== null; chunk = await readChunk(reader)) rest.push(chunk);
    expect(rest.every((chunk) => chunk === ": ping\n\n")).toBe(true);
    expect(mocks.unsubscribes[0]).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes when the client aborts", async () => {
    const controller = new AbortController();
    const response = await call(getEvents, TOKEN, { signal: controller.signal });
    const reader = response.body!.getReader();
    await readChunk(reader);
    controller.abort();
    expect(await reader.read()).toEqual({ value: undefined, done: true });
    expect(mocks.unsubscribes[0]).toHaveBeenCalledTimes(1);

    // A later publish must not reach the closed stream (no enqueue-after-close errors).
    publishTicketCheckedIn({ rsvpId: "rsvp_1", checkedInAt: CHECKED_AT });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("cleans up when the reader cancels", async () => {
    const response = await call(getEvents, TOKEN);
    const reader = response.body!.getReader();
    await readChunk(reader);
    await reader.cancel();
    expect(mocks.unsubscribes[0]).toHaveBeenCalledTimes(1);
    publishTicketCheckedIn({ rsvpId: "rsvp_1", checkedInAt: CHECKED_AT });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("keeps an attendee's phone and laptop connected at the same time", async () => {
    mocks.clientIp = "198.51.100.20";
    const phone = (await call(getEvents, TOKEN)).body!.getReader();
    mocks.clientIp = "203.0.113.7";
    const laptop = (await call(getEvents, TOKEN)).body!.getReader();
    await expect(readChunk(phone)).resolves.toContain("event: state");
    await expect(readChunk(laptop)).resolves.toContain("event: state");
    expect(ticketStreamCounts("rsvp_1").ticket).toBe(2);

    publishTicketCheckedIn({ rsvpId: "rsvp_1", checkedInAt: CHECKED_AT });
    await expect(readChunk(phone)).resolves.toContain("event: checked-in");
    await expect(readChunk(laptop)).resolves.toContain("event: checked-in");
    expect(ticketStreamCounts("rsvp_1").ticket).toBe(0);
  });

  it("closes the oldest stream of a ticket instead of letting one ticket hold many", async () => {
    const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    for (let i = 0; i < MAX_STREAMS_PER_TICKET; i += 1) {
      const reader = (await call(getEvents, TOKEN)).body!.getReader();
      await expect(readChunk(reader)).resolves.toContain("event: state");
      readers.push(reader);
    }
    expect(ticketStreamCounts("rsvp_1").ticket).toBe(MAX_STREAMS_PER_TICKET);

    for (let extra = 0; extra < 3; extra += 1) {
      const response = await call(getEvents, TOKEN);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      await expect(readChunk(reader)).resolves.toContain("event: state");
      readers.push(reader);
      expect(await readers[extra]!.read()).toEqual({ value: undefined, done: true });
      expect(mocks.unsubscribes[extra]).toHaveBeenCalledTimes(1);
      expect(ticketStreamCounts("rsvp_1").ticket).toBe(MAX_STREAMS_PER_TICKET);
    }

    publishTicketCheckedIn({ rsvpId: "rsvp_1", checkedInAt: CHECKED_AT });
    for (const reader of readers.slice(3)) await expect(readChunk(reader)).resolves.toContain("event: checked-in");
  });

  it("answers 429 to one more stream from an address that already holds its maximum", async () => {
    for (let i = 0; i < MAX_STREAMS_PER_ADDRESS; i += 1) openTicketStream(`rsvp_other_${i}`, "203.0.113.7", vi.fn());
    const refused = await call(getEvents, TOKEN);
    expect(refused.status).toBe(429);
    expect(await refused.text()).toBe("");
    expect(ticketStreamCounts("rsvp_1", "203.0.113.7")).toEqual({ total: MAX_STREAMS_PER_ADDRESS, ticket: 0, address: MAX_STREAMS_PER_ADDRESS });
    expect(mocks.unsubscribes).toHaveLength(0);

    mocks.clientIp = "198.51.100.30";
    const other = await call(getEvents, TOKEN);
    expect(other.status).toBe(200);
    await other.body!.cancel();
  });

  it("serves a new attendee when the process is full by closing a stream of the busiest address", async () => {
    const heavy: Array<ReturnType<typeof vi.fn>> = [];
    for (let i = 0; i < MAX_OPEN_TICKET_STREAMS; i += 1) {
      const close = vi.fn();
      const address = `10.0.${i % (MAX_OPEN_TICKET_STREAMS / MAX_STREAMS_PER_ADDRESS)}.1`;
      expect(openTicketStream(`rsvp_heavy_${i}`, address, close)).not.toBeNull();
      heavy.push(close);
    }
    expect(ticketStreamCounts().total).toBe(MAX_OPEN_TICKET_STREAMS);

    const response = await call(getEvents, TOKEN);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await expect(readChunk(reader)).resolves.toContain("event: state");
    expect(heavy.filter((close) => close.mock.calls.length > 0)).toHaveLength(1);
    expect(ticketStreamCounts("rsvp_1", "203.0.113.7")).toEqual({ total: MAX_OPEN_TICKET_STREAMS, ticket: 1, address: 1 });
    await reader.cancel();
    expect(ticketStreamCounts().total).toBe(MAX_OPEN_TICKET_STREAMS - 1);
  });
});
