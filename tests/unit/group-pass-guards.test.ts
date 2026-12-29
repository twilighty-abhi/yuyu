import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/*
 * Event-group pass guards (docs/EVENT_GROUPS.md): the PASS_REQUIRED refusal
 * on the public and mobile RSVP routes, reserved event slugs, and the pass
 * pages kept out of caches and crawlers.
 */

const mocks = vi.hoisted(() => ({ auth: vi.fn(), submit: vi.fn(), limitById: vi.fn(), limit: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/rsvpCore", () => ({ submitRsvpCore: mocks.submit }));
vi.mock("@/lib/rateLimit", () => ({
  getClientIpFromHeaders: () => "203.0.113.7",
  checkRateLimitById: mocks.limitById,
  checkRateLimit: mocks.limit,
  checkRegistrationRateLimit: async () => true,
  registrationRateLimit: async () => ({ ok: true }),
}));

import { POST } from "@/app/api/rsvp/route";
import { classifyActionError, mobileActionError } from "@/lib/mobile/http";
import { proxy } from "@/proxy";
import robots from "@/app/robots";
import { RESERVED_EVENT_SLUGS, isReservedEventSlug } from "@/lib/slug";
import { updateEventSlugSchema } from "@/lib/validators";

/** A signed-out page without a token: never in a shared cache (it carries a CSP nonce), but kept for the back-forward cache (proxy.ts). */
const PAGE_CACHE_CONTROL = "private, no-cache, no-transform";

const PASS_REQUIRED = { ok: false as const, error: "This event is part of an event group. Register on the group page: /acme/g/science-weekend", code: "PASS_REQUIRED" as const };

function post(body: unknown) {
  return POST(new Request("https://events.example.test/api/rsvp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.limitById.mockResolvedValue(true);
  mocks.limit.mockResolvedValue(true);
  mocks.auth.mockResolvedValue(null);
});

describe("public RSVP route", () => {
  it("answers 409 with the core's message for PASS_REQUIRED", async () => {
    mocks.submit.mockResolvedValue(PASS_REQUIRED);
    const response = await post({ orgSlug: "acme", eventSlug: "day-one", guestEmail: "a@example.test", name: "Ada" });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(PASS_REQUIRED);
  });

  it("keeps 400 for other refusals", async () => {
    mocks.submit.mockResolvedValue({ ok: false, error: "This event is not open for RSVP." });
    const response = await post({ orgSlug: "acme", eventSlug: "day-one", guestEmail: "a@example.test", name: "Ada" });
    expect(response.status).toBe(400);
    mocks.submit.mockResolvedValue({ ok: false, error: "Teams only.", code: "TEAM_REQUIRED" });
    expect((await post({ orgSlug: "acme", eventSlug: "day-one", guestEmail: "a@example.test", name: "Ada" })).status).toBe(400);
  });
});

describe("mobile error mapping", () => {
  it("passes PASS_REQUIRED through as a 409 with the core's message", async () => {
    expect(classifyActionError(PASS_REQUIRED)).toBe("PASS_REQUIRED");
    const response = mobileActionError(PASS_REQUIRED);
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ ok: false, error: { code: "PASS_REQUIRED", message: PASS_REQUIRED.error } });
  });
});

describe("reserved event slugs", () => {
  it("reserves the fixed /{org}/g and /{org}/i routes", () => {
    expect([...RESERVED_EVENT_SLUGS].sort()).toEqual(["g", "i"]);
    expect(isReservedEventSlug("g")).toBe(true);
    expect(isReservedEventSlug("i")).toBe(true);
    for (const slug of ["g-1", "gg", "group", "i-1", "id"]) expect(isReservedEventSlug(slug)).toBe(false);
  });

  it("refuses g and i as a chosen event address", () => {
    for (const slug of ["g", "i"]) {
      expect(updateEventSlugSchema.safeParse({ organisationSlug: "acme", eventId: "evt_1", slug }).success).toBe(false);
    }
    expect(updateEventSlugSchema.safeParse({ organisationSlug: "acme", eventId: "evt_1", slug: "g-1" }).success).toBe(true);
  });
});

describe("pass pages stay private", () => {
  it("marks the pass and manage pages no-store", async () => {
    for (const path of ["/pass/" + "v".repeat(43), "/pass/manage/" + "m".repeat(43), "/pass"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toContain("no-store");
      expect(response.headers.get("cache-control"), path).toContain("private");
    }
    for (const path of ["/passport", "/acme/pass", "/acme/g/science-weekend"]) {
      const response = await proxy(new NextRequest(`https://events.example.test${path}`));
      expect(response.headers.get("cache-control"), path).toBe(PAGE_CACHE_CONTROL);
    }
  });

  it("keeps crawlers off /pass/", () => {
    const rules = robots().rules;
    const disallow = (Array.isArray(rules) ? rules[0] : rules)?.disallow;
    expect(disallow).toEqual(expect.arrayContaining(["/pass/"]));
  });
});
