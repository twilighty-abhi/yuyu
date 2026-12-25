import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Personal agenda limits (lib/core/agenda.ts `rateLimited`): ticket holders
 * are limited per ticket (`agenda`) and, much more widely, per client address
 * (`agendaIp`), so guests on one venue network don't share one small budget.
 * Signed-in people are limited per account only.
 */

const network = vi.hoisted(() => ({ ip: "203.0.113.10" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": network.ip }) }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: vi.fn() }));
vi.mock("@/lib/core/eventProgramme", () => ({ eventWebsiteContextForUser: vi.fn(), revalidateEventWebsitePaths: vi.fn() }));

import { rateLimited } from "@/lib/core/agenda";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";

// The in-memory store stands in for Redis outside production (lib/rateLimit.ts).
const originalRedis = process.env.REDIS_URL;
beforeAll(() => {
  delete process.env.REDIS_URL;
});
afterAll(() => {
  if (originalRedis !== undefined) process.env.REDIS_URL = originalRedis;
});

let sequence = 0;
beforeEach(() => {
  sequence += 1;
  network.ip = `203.0.113.${sequence}`;
});

const ticket = (label: string) => ({ kind: "ticket" as const, ticketToken: `ticket_${label}_${sequence}_abcdefghijklmnop` });

describe("personal agenda rate limits", () => {
  it("lets hundreds of guests on one venue address star past the per-ticket limit", async () => {
    // 300 guests behind one NAT address, five stars each: 1,500 changes in a minute.
    for (let guest = 0; guest < 300; guest += 1) {
      for (let star = 0; star < 5; star += 1) expect(await rateLimited(ticket(`guest${guest}`))).toBe(false);
    }
  });

  it("limits one ticket to 120 a minute, from any address", async () => {
    const actor = ticket("busy");
    for (let index = 0; index < 120; index += 1) {
      network.ip = `198.51.100.${index % 250}`;
      expect(await rateLimited(actor)).toBe(false);
    }
    network.ip = "198.51.100.251";
    expect(await rateLimited(actor)).toBe(true);
    // Another ticket on the same address is unaffected.
    expect(await rateLimited(ticket("other"))).toBe(false);
  });

  it("still stops one address flooding with many tickets", async () => {
    // Fill the address bucket directly, then any ticket from it is refused.
    const key = `ip:${getClientIpFromHeaders(new Headers({ "x-real-ip": network.ip }))}`;
    for (let index = 0; index < 3000; index += 1) await checkRateLimitById("agendaIp", key);
    expect(await rateLimited(ticket("fresh"))).toBe(true);
  });

  it("limits signed-in people per account, not per address", async () => {
    const actor = { kind: "user" as const, userId: `user_${sequence}` };
    for (let index = 0; index < 120; index += 1) expect(await rateLimited(actor)).toBe(false);
    expect(await rateLimited(actor)).toBe(true);
    expect(await rateLimited({ kind: "user", userId: `user_${sequence}_b` })).toBe(false);
  });
});
