import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), touch: vi.fn(), limit: vi.fn(), after: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: mocks.after }));
vi.mock("@/lib/api/v1/credentials", () => ({ authenticateApiCredential: mocks.authenticate, touchApiCredential: mocks.touch }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimitById: mocks.limit }));

import { handleMachineApiRequest } from "@/lib/api/v1/handler";
import { machineApiLimiterFor } from "@/lib/api/v1/limiter";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.limit.mockResolvedValue(true);
});

describe("machine API request boundary", () => {
  it("returns the same generic authentication error when no credential resolves", async () => {
    mocks.authenticate.mockResolvedValue(null);
    const response = await handleMachineApiRequest(new Request("https://example.test/api/v1/events"), "events:read", vi.fn());
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "INVALID_CREDENTIAL" } });
  });

  it("checks exact scopes and does not call the operation when missing", async () => {
    mocks.authenticate.mockResolvedValue({ apiClientId: "client_1", credentialId: "credential_1", organisationId: "org_1", scopes: new Set(["participants:read"]), lastUsedAt: null });
    const operation = vi.fn();
    const response = await handleMachineApiRequest(new Request("https://example.test/api/v1/events"), "events:read", operation);
    expect(response.status).toBe(403);
    expect(operation).not.toHaveBeenCalled();
  });

  it("uses a stable client-derived rate subject and passes tenant context", async () => {
    const context = { apiClientId: "client_1", credentialId: "credential_1", organisationId: "org_1", scopes: new Set(["events:read"]), lastUsedAt: null };
    mocks.authenticate.mockResolvedValue(context);
    const operation = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const response = await handleMachineApiRequest(new Request("https://example.test/api/v1/events"), "events:read", operation);
    expect(response.status).toBe(204);
    expect(mocks.limit).toHaveBeenCalledWith("apiRead", expect.stringMatching(/^api-client:[a-f0-9]{32}$/));
    expect(operation).toHaveBeenCalledWith(context);
    expect(mocks.after).toHaveBeenCalledOnce();
  });

  it("uses the same client limit when credentials are rotated", async () => {
    const base = { apiClientId: "client_1", organisationId: "org_1", scopes: new Set(["events:read"]), lastUsedAt: null };
    mocks.authenticate
      .mockResolvedValueOnce({ ...base, credentialId: "credential_old" })
      .mockResolvedValueOnce({ ...base, credentialId: "credential_new" });
    const operation = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const request = new Request("https://example.test/api/v1/events");
    await handleMachineApiRequest(request, "events:read", operation);
    await handleMachineApiRequest(request, "events:read", operation);
    expect(mocks.limit.mock.calls[0]?.[1]).toBe(mocks.limit.mock.calls[1]?.[1]);
  });

  it("counts a route against the bucket it names", async () => {
    mocks.authenticate.mockResolvedValue({ apiClientId: "client_1", credentialId: "credential_1", organisationId: "org_1", scopes: new Set(["events:read"]), lastUsedAt: null });
    const operation = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await handleMachineApiRequest(new Request("https://example.test/api/v1/events"), "events:read", operation, { limiter: "apiWrite" });
    expect(mocks.limit).toHaveBeenCalledWith("apiWrite", expect.stringMatching(/^api-client:[a-f0-9]{32}$/));
  });

  it("never counts a write in the read bucket, whatever the route asks for", async () => {
    mocks.authenticate.mockResolvedValue({ apiClientId: "client_1", credentialId: "credential_1", organisationId: "org_1", scopes: new Set(["events:read"]), lastUsedAt: null });
    const operation = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await handleMachineApiRequest(new Request("https://example.test/api/v1/events", { method: "POST" }), "events:read", operation, { limiter: "apiRead" });
    expect(mocks.limit).toHaveBeenCalledWith("apiWrite", expect.any(String));
  });

  it("refuses a rate-limited client before the operation runs", async () => {
    mocks.authenticate.mockResolvedValue({ apiClientId: "client_1", credentialId: "credential_1", organisationId: "org_1", scopes: new Set(["series:read"]), lastUsedAt: null });
    mocks.limit.mockResolvedValue(false);
    const operation = vi.fn();
    const response = await handleMachineApiRequest(new Request("https://example.test/api/v1/series"), "series:read", operation);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(operation).not.toHaveBeenCalled();
  });
});

describe("machine API limiter choice", () => {
  it("defaults safe methods to apiRead and everything else to apiWrite", () => {
    expect(machineApiLimiterFor("GET")).toBe("apiRead");
    expect(machineApiLimiterFor("HEAD")).toBe("apiRead");
    expect(machineApiLimiterFor("get")).toBe("apiRead");
    expect(machineApiLimiterFor("POST")).toBe("apiWrite");
    expect(machineApiLimiterFor("PATCH")).toBe("apiWrite");
    expect(machineApiLimiterFor("DELETE")).toBe("apiWrite");
  });

  it("lets a read route choose the stricter bucket but never lets a write choose the read bucket", () => {
    expect(machineApiLimiterFor("GET", "apiWrite")).toBe("apiWrite");
    expect(machineApiLimiterFor("GET", "apiRead")).toBe("apiRead");
    expect(machineApiLimiterFor("PUT", "apiRead")).toBe("apiWrite");
  });
});
