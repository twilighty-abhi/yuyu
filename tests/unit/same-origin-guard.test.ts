import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  submitRsvp: vi.fn(),
  submitFeedback: vi.fn(),
  limit: vi.fn(),
  eventFind: vi.fn(),
  reportOpsAlert: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/rsvpCore", () => ({ submitRsvpCore: mocks.submitRsvp }));
vi.mock("@/lib/feedback", () => ({ submitFeedback: mocks.submitFeedback }));
vi.mock("@/lib/rateLimit", () => ({ getClientIpFromHeaders: () => "203.0.113.7", checkRateLimitById: mocks.limit, checkRegistrationRateLimit: mocks.limit, registrationRateLimit: async (...args: unknown[]) => ((await mocks.limit(...args)) ? { ok: true } : { ok: false, window: "minute", message: "Too many registration attempts. Please try again shortly.", retryAfterSeconds: 60 }), hasRateLimitRoom: mocks.limit, recordRateLimitHit: vi.fn(), recordGuestConfirmation: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { event: { findFirst: mocks.eventFind } } }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: mocks.reportOpsAlert, sanitizeAlertPath: (path: string) => path }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { POST as rsvpPost } from "@/app/api/rsvp/route";
import { POST as feedbackPost } from "@/app/api/feedback/route";
import { POST as stationPost } from "@/app/api/check-in/station/route";
import { POST as clientErrorPost } from "@/app/api/client-errors/route";
import { configuredPublicOrigin, hasJsonContentType, isSameOriginMutation, refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";

const PUBLIC_ORIGIN = "https://events.example.test";

function post(path: string, headers: Record<string, string>, body: unknown = {}) {
  return new Request(`${PUBLIC_ORIGIN}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}
const json = { "content-type": "application/json" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", PUBLIC_ORIGIN);
  vi.stubEnv("AUTH_URL", PUBLIC_ORIGIN);
  vi.stubEnv("NODE_ENV", "production");
  mocks.limit.mockResolvedValue(true);
  mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
  mocks.submitRsvp.mockResolvedValue({ ok: true, data: { status: "CONFIRMED", ticketToken: "ticket-token-1", teamId: null } });
  mocks.submitFeedback.mockResolvedValue({ ok: true, data: { certificateToken: null } });
  mocks.eventFind.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

describe("same-origin guard for route-handler mutations", () => {
  it("takes the comparison origin from configuration only", () => {
    expect(configuredPublicOrigin()).toBe(PUBLIC_ORIGIN);
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://Events.Example.Test:443/some/path/");
    expect(configuredPublicOrigin()).toBe(PUBLIC_ORIGIN);
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
    vi.stubEnv("AUTH_URL", "https://auth.example.test");
    expect(configuredPublicOrigin()).toBe("https://auth.example.test");
    vi.stubEnv("AUTH_URL", "not a url");
    expect(configuredPublicOrigin()).toBeNull();
  });

  it("lets the browser's Sec-Fetch-Site decide when it is present", () => {
    expect(isSameOriginMutation(post("/x", { "sec-fetch-site": "same-origin" }))).toBe(true);
    // A browser on a hostname other than the configured one still attests same-origin.
    expect(isSameOriginMutation(post("/x", { "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:3000" }))).toBe(true);
    for (const site of ["cross-site", "same-site", "none", "anything-else"]) {
      expect(isSameOriginMutation(post("/x", { "sec-fetch-site": site, origin: PUBLIC_ORIGIN }))).toBe(false);
    }
  });

  it("compares Origin with the configured public origin when Sec-Fetch-Site is absent", () => {
    expect(isSameOriginMutation(post("/x", { origin: PUBLIC_ORIGIN }))).toBe(true);
    for (const origin of ["https://evil.example", "https://sub.events.example.test", "http://events.example.test", "https://events.example.test:8443", "null", "garbage"]) {
      expect(isSameOriginMutation(post("/x", { origin }))).toBe(false);
    }
  });

  it("ignores client-supplied forwarding headers and, in production, the Host header", () => {
    const forged = { origin: "https://evil.example", host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https", forwarded: "host=evil.example;proto=https" };
    expect(isSameOriginMutation(post("/x", forged))).toBe(false);
    // Without any configured URL a production process refuses a browser origin it cannot confirm.
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
    vi.stubEnv("AUTH_URL", "");
    expect(isSameOriginMutation(post("/x", { origin: PUBLIC_ORIGIN, host: "events.example.test" }))).toBe(false);
  });

  it("accepts the request's own Host outside production only", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(isSameOriginMutation(post("/x", { origin: "http://192.168.1.20:3000", host: "192.168.1.20:3000" }))).toBe(true);
    expect(isSameOriginMutation(post("/x", { origin: "https://evil.example", host: "192.168.1.20:3000" }))).toBe(false);
    expect(isSameOriginMutation(post("/x", { origin: "https://evil.example", host: "192.168.1.20:3000", "x-forwarded-host": "evil.example" }))).toBe(false);
  });

  it("allows non-browser clients, which send neither header", () => {
    expect(isSameOriginMutation(post("/x", {}))).toBe(true);
    expect(refuseCrossSiteJsonMutation(post("/x", json))).toBeNull();
    expect(refuseCrossSiteJsonMutation(post("/x", { "content-type": "application/json; charset=utf-8" }))).toBeNull();
  });

  it("requires a JSON content type", async () => {
    expect(hasJsonContentType(post("/x", { "content-type": "Application/JSON" }))).toBe(true);
    for (const type of ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp", "text/json"]) {
      const refused = refuseCrossSiteJsonMutation(post("/x", { "content-type": type }));
      expect(refused?.status).toBe(415);
    }
    // fetch() labels a string body text/plain when no type is given.
    const refused = refuseCrossSiteJsonMutation(post("/x", {}));
    expect(refused?.status).toBe(415);
    expect(refused?.headers.get("cache-control")).toBe("no-store");
    await expect(refused?.json()).resolves.toEqual({ ok: false, error: "Send this request as JSON." });
  });
});

describe("POST /api/rsvp (session cookie)", () => {
  const body = { orgSlug: "org", eventSlug: "event", answers: {} };

  it("refuses a signed-in registration started by another origin", async () => {
    for (const headers of [
      { ...json, origin: "https://evil.example" },
      { "content-type": "text/plain", origin: "https://evil.example" },
      { ...json, origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-site" },
      { ...json, origin: "https://evil.example", "x-forwarded-host": "evil.example" },
    ]) {
      const response = await rsvpPost(post("/api/rsvp", headers, body));
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ ok: false });
    }
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.limit).not.toHaveBeenCalled();
    expect(mocks.submitRsvp).not.toHaveBeenCalled();
  });

  it("refuses a body that is not declared as JSON, even same-origin", async () => {
    const response = await rsvpPost(post("/api/rsvp", { "content-type": "text/plain", origin: PUBLIC_ORIGIN }, body));
    expect(response.status).toBe(415);
    expect(mocks.submitRsvp).not.toHaveBeenCalled();
  });

  it("keeps the public form working for guests and members, and non-browser clients", async () => {
    mocks.auth.mockResolvedValue(null);
    const guest = { ...body, name: "Ada", guestEmail: "ada@example.test" };
    for (const headers of [
      { ...json, origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-origin" },
      { ...json, origin: PUBLIC_ORIGIN },
      { ...json },
    ]) {
      const response = await rsvpPost(post("/api/rsvp", headers, guest));
      expect(response.status).toBe(200);
    }
    expect(mocks.submitRsvp).toHaveBeenCalledTimes(3);
    expect(mocks.submitRsvp).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ userId: null, team: undefined }));
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    await rsvpPost(post("/api/rsvp", { ...json, origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-origin" }, body));
    expect(mocks.submitRsvp).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ userId: "user_1", team: undefined }));
  });
});

describe("other guarded route handlers", () => {
  it("POST /api/check-in/station refuses cross-site and non-JSON requests before any lookup", async () => {
    const body = { organisationSlug: "org", eventSlug: "event", action: "checkInRsvp", rsvpId: "rsvp_1" };
    expect((await stationPost(post("/api/check-in/station", { ...json, origin: "https://evil.example" }, body))).status).toBe(403);
    expect((await stationPost(post("/api/check-in/station", { "content-type": "text/plain", origin: PUBLIC_ORIGIN }, body))).status).toBe(415);
    expect(mocks.eventFind).not.toHaveBeenCalled();
    // The mobile app's station mode (no Origin) and the station page still reach the handler.
    await stationPost(post("/api/check-in/station", json, body));
    await stationPost(post("/api/check-in/station", { ...json, origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-origin" }, body));
    expect(mocks.eventFind).toHaveBeenCalledTimes(2);
  });

  it("POST /api/feedback refuses cross-site and non-JSON requests, and still serves the form and the apps", async () => {
    const body = { orgSlug: "org", eventSlug: "event", answers: {} };
    expect((await feedbackPost(post("/api/feedback", { ...json, origin: "https://evil.example" }, body))).status).toBe(403);
    expect((await feedbackPost(post("/api/feedback", { "content-type": "text/plain" }, body))).status).toBe(415);
    expect(mocks.submitFeedback).not.toHaveBeenCalled();
    expect((await feedbackPost(post("/api/feedback", json, body))).status).toBe(200);
    expect((await feedbackPost(post("/api/feedback", { ...json, origin: PUBLIC_ORIGIN }, body))).status).toBe(200);
    expect(mocks.submitFeedback).toHaveBeenCalledTimes(2);
  });

  it("POST /api/client-errors drops a report whose Origin is foreign, still with an empty 204", async () => {
    const report = { boundary: "route", message: "boom" };
    const foreign = await clientErrorPost(post("/api/client-errors", { ...json, origin: "https://evil.example" }, report));
    expect(foreign.status).toBe(204);
    expect(mocks.reportOpsAlert).not.toHaveBeenCalled();
    const own = await clientErrorPost(post("/api/client-errors", { ...json, origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-origin" }, report));
    expect(own.status).toBe(204);
    expect(mocks.reportOpsAlert).toHaveBeenCalledTimes(1);
  });
});

/*
 * Every route handler that exports a state-changing method needs a recorded
 * decision. A new one fails this test until it is added here, either guarded
 * or with the reason it does not need the guard.
 */
describe("inventory of state-changing route handlers", () => {
  const DECISIONS: Record<string, "guarded" | "same-origin" | "authjs" | "bearer-secret" | "unsubscribe-token" | "provider-signature" | "wallet-service" | "machine-bearer" | "oauth-client"> = {
    // Optional Auth.js session cookie; public form, mobile apps use /api/mobile/v1/rsvp.
    "app/api/rsvp/route.ts": "guarded",
    // Door registration (docs/FEATURES.md, "On-the-spot registration"): signed-out, but registrations only from Yuyu's own form.
    "app/api/door-registration/route.ts": "guarded",
    // Station proof cookie; also called by the mobile apps, which send no Origin.
    "app/api/check-in/station/route.ts": "guarded",
    // Station lists and room mode (docs/SESSION_CHECK_IN.md): the same station proof cookie.
    "app/api/check-in/station/lists/route.ts": "guarded",
    // Anonymous; called by the feedback page and the mobile apps (JSON, no Origin).
    "app/api/feedback/route.ts": "guarded",
    "app/api/feedback/certificate/claim/route.ts": "guarded",
    // Anonymous follow requests and confirmations (docs/FOLLOWERS.md): JSON from Yuyu's own pages only.
    "app/api/follow/route.ts": "guarded",
    "app/api/follow/confirm/route.ts": "guarded",
    // Anonymous browser crash reports; always an empty 204, so only the origin check applies.
    "app/api/client-errors/route.ts": "same-origin",
    // Anonymous page visit counts; always an empty 204, no cookie read or set.
    "app/api/visits/route.ts": "same-origin",
    // Anonymous registration form step counts; always an empty 204, no cookie read or set.
    "app/api/form-events/route.ts": "same-origin",
    // Auth.js verifies its own CSRF token on every POST.
    "app/api/auth/[...nextauth]/route.ts": "authjs",
    // Scheduler endpoint: CRON_SECRET bearer, no cookie.
    "app/api/internal/outbox/route.ts": "bearer-secret",
    // RFC 8058 one-click unsubscribe: mail providers POST from their own
    // servers without an Origin; the signed token in the URL is the only
    // authorisation, and no cookie is read (docs/EMAIL_PREFERENCES.md).
    "app/api/email/unsubscribe/route.ts": "unsubscribe-token",
    // Email-provider bounce webhooks: the provider's servers POST without an
    // Origin; each request is checked with the provider's signature or saved
    // secret, and no cookie is read (docs/EMAIL_BOUNCES.md#provider-webhooks).
    "app/api/email-events/[provider]/route.ts": "provider-signature",
    // PassKit web service (docs/WALLET_PASSES.md): Apple Wallet sends the
    // pass's own "ApplePass" token, never a cookie, and no Origin; the log
    // endpoint takes no credential and changes nothing.
    "app/api/wallet/apple/v1/devices/[deviceId]/registrations/[passTypeId]/[serial]/route.ts": "wallet-service",
    "app/api/wallet/apple/v1/log/route.ts": "wallet-service",
    // MCP server (docs/MCP.md): a machine API bearer credential, never a
    // cookie; a browser Origin other than the instance's is refused in
    // lib/mcp/handler.ts (the transport's DNS-rebinding rule).
    "app/api/mcp/route.ts": "machine-bearer",
    // MCP OAuth (docs/MCP.md): the client authenticates in the request
    // (client id, secret or nothing for public clients, with PKCE); no
    // cookie is read, so a cross-site page gains nothing by posting.
    "app/api/mcp/oauth/register/route.ts": "oauth-client",
    "app/api/mcp/oauth/token/route.ts": "oauth-client",
    "app/api/mcp/oauth/revoke/route.ts": "oauth-client",
  };
  const MUTATION_EXPORT = /export\s+(?:const|async\s+function|function)\s+(?:POST|PUT|PATCH|DELETE)\b|export\s+const\s+\{[^}]*\b(?:POST|PUT|PATCH|DELETE)\b[^}]*\}/;
  const root = process.cwd();
  const routes = readdirSync(join(root, "app"), { recursive: true, encoding: "utf8" })
    .map((file) => `app/${file.split("\\").join("/")}`)
    .filter((file) => /\/route\.tsx?$/.test(file))
    .map((file) => ({ file, source: readFileSync(join(root, file), "utf8") }))
    .filter(({ source }) => MUTATION_EXPORT.test(source));

  it("finds the known handlers", () => {
    const files = routes.map(({ file }) => file);
    for (const file of Object.keys(DECISIONS)) expect(files).toContain(file);
    expect(files.filter((file) => file.startsWith("app/api/mobile/v1/")).length).toBeGreaterThan(20);
  });

  it("has a decision for every handler outside the bearer-authenticated mobile and machine APIs", () => {
    const undecided = routes.map(({ file }) => file).filter((file) => !file.startsWith("app/api/mobile/v1/") && !file.startsWith("app/api/v1/") && !(file in DECISIONS));
    expect(undecided, "add the same-origin guard (lib/sameOriginGuard.ts) or record why it is not needed").toEqual([]);
  });

  it("applies the guard where the decision says so", () => {
    for (const { file, source } of routes) {
      const decision = DECISIONS[file];
      if (decision === "guarded") expect(source, file).toContain("refuseCrossSiteJsonMutation(request)");
      if (decision === "same-origin") expect(source, file).toContain("isSameOriginMutation(request)");
      if (decision === "authjs") expect(source, file).toMatch(/export const \{ GET, POST \} = handlers;/);
      if (decision === "unsubscribe-token") {
        expect(source, file).toContain("unsubscribeWithToken(token)");
        expect(source, file).not.toMatch(/cookies\(|auth\(\)/);
      }
      if (decision === "provider-signature") {
        expect(source, file).toContain("handleProviderRequest(config,");
        expect(source, file).not.toMatch(/cookies\(|auth\(\)|@\/lib\/auth"|next\/headers/);
      }
      if (decision === "bearer-secret") {
        expect(source, file).toContain("bearerSecretMatches(request.headers.get(\"authorization\")");
        expect(source, file).not.toMatch(/@\/lib\/auth"|next\/headers/);
      }
      if (decision === "machine-bearer") {
        expect(source, file).toContain("handleMcpRequest(request)");
        expect(source, file).not.toMatch(/@\/lib\/auth"|next\/headers/);
        const handler = readFileSync(join(root, "lib/mcp/handler.ts"), "utf8");
        expect(handler).toContain('const authorization = request.headers.get("authorization");');
        expect(handler).toContain("authenticateApiCredential(authorization)");
        expect(handler).toContain("authenticateMcpAccessToken(authorization)");
        expect(handler).toContain('isAllowedMcpOrigin(request.headers.get("origin"), request.url)');
        expect(handler).not.toMatch(/from "@\/lib\/auth"|from "next\/headers"|cookies\(/);
      }
      if (decision === "oauth-client") {
        expect(source, file).toMatch(/readOAuthForm\(request\)|readBoundedJson\(request,/);
        expect(source, file).not.toMatch(/cookies\(|auth\(\)|@\/lib\/auth"|next\/headers/);
      }
      if (decision === "wallet-service") {
        expect(source, file).toContain('from "@/lib/wallet/webService"');
        expect(source, file).not.toMatch(/@\/lib\/auth"|next\/headers/);
      }
    }
  });

  it("keeps the PassKit web service free of cookie authentication", () => {
    const service = readFileSync(join(root, "lib/wallet/webService.ts"), "utf8");
    expect(service).not.toMatch(/from "@\/lib\/auth"|from "next\/headers"|cookies\(/);
    expect(service).toContain('applePassAuthorization(request.headers.get("authorization"))');
  });

  it("keeps the machine API writes free of cookie authentication", () => {
    // Machine API credentials are bearer values a browser never sends on its
    // own (docs/API.md#writes); every write goes through handleMachineApiWrite.
    const writes = routes.filter(({ file }) => file.startsWith("app/api/v1/"));
    expect(writes.length).toBeGreaterThanOrEqual(10);
    for (const { file, source } of writes) {
      expect(source, file).not.toMatch(/from "@\/lib\/auth"|from "next\/headers"|cookies\(/);
      expect(source, file).toContain("handleMachineApiWrite(request, ");
    }
    const plumbing = readFileSync(join(root, "lib/api/v1/writes.ts"), "utf8") + readFileSync(join(root, "lib/api/v1/handler.ts"), "utf8") + readFileSync(join(root, "lib/api/v1/idempotency.ts"), "utf8");
    expect(plumbing).not.toMatch(/from "@\/lib\/auth"|from "next\/headers"|cookies\(/);
  });

  it("keeps the mobile API free of cookie authentication", () => {
    // Bearer tokens are not sent by a browser on its own, so these handlers
    // need no origin check as long as none of them reads the web session.
    for (const { file, source } of routes) {
      if (!file.startsWith("app/api/mobile/v1/")) continue;
      expect(source, file).not.toMatch(/from "@\/lib\/auth"|from "next\/headers"/);
      expect(source, file).toMatch(/from "@\/lib\/mobile\/(?:route|events|judging|http)"/);
    }
    const plumbing = readFileSync(join(root, "lib/mobile/route.ts"), "utf8") + readFileSync(join(root, "lib/mobileAuth.ts"), "utf8");
    expect(plumbing).not.toMatch(/from "@\/lib\/auth"|cookies\(/);
  });
});
