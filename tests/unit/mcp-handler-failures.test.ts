import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/*
 * What operators and clients see when something breaks inside /api/mcp
 * (docs/MCP.md): a failing step before the SDK still answers in the
 * JSON-RPC error shape; a failing tool or resource is logged with a
 * non-sensitive classifier (never the message) and counted by the API
 * monitor, although JSON-RPC answers it with HTTP 200.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  rateLimit: vi.fn(),
  settings: vi.fn(),
  listEvents: vi.fn(),
  guide: vi.fn(),
}));
vi.mock("@/lib/api/v1/credentials", () => ({ authenticateApiCredential: mocks.authenticate, touchApiCredential: vi.fn() }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), checkRateLimitById: mocks.rateLimit }));
vi.mock("@/lib/mcp/settings", () => ({ loadMcpSettings: mocks.settings }));
vi.mock("@/lib/mcp/usage", () => ({ recordMcpUsage: vi.fn() }));
vi.mock("@/lib/api/v1/events", () => ({ listApiEvents: mocks.listEvents, getApiEvent: vi.fn() }));
vi.mock("@/lib/mcp/resources", () => ({ readAgentEmailGuide: mocks.guide }));

import { POST } from "@/app/api/mcp/route";
import { MCP_ROUTE_ID } from "@/lib/mcp/handler";
import { MCP_EMAIL_GUIDE_URI, describeMcpError } from "@/lib/mcp/server";
import { getApiMonitorSnapshot } from "@/lib/apiMonitor";

const ENDPOINT = "https://yuyu.test/api/mcp";
const SECRET = "SELECT secret FROM private_table WHERE email = 'person@example.test'";

class FakePrismaError extends Error {
  readonly code = "P2024";
  constructor() {
    super(SECRET);
    this.name = "PrismaClientKnownRequestError";
  }
}

/** A copy: the monitor's own record changes in place. */
function monitored() {
  const route = getApiMonitorSnapshot().routes.find((entry) => entry.routeId === MCP_ROUTE_ID);
  return { total: route?.total ?? 0, errors: route?.errors ?? 0, lastErrorMessage: route?.lastErrorMessage ?? null };
}

function rawPost() {
  return POST(new Request(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer test" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } }),
  }));
}

async function connect() {
  const client = new Client({ name: "yuyu-unit-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    fetch: async (input, init) => {
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      return POST(new Request(request.url, { method: "POST", headers: request.headers, body: await request.text() }));
    },
    requestInit: { headers: { Authorization: "Bearer test" } },
  });
  await client.connect(transport);
  return client;
}

let logged: { mock: { calls: unknown[][] }; mockRestore: () => void };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticate.mockResolvedValue({ apiClientId: "client_1", credentialId: "cred_1", organisationId: "org_1", scopes: new Set(["mcp:use", "events:read"]), lastUsedAt: null });
  mocks.rateLimit.mockResolvedValue(true);
  mocks.settings.mockResolvedValue({ enabled: true, toolGroups: ["events"] });
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  logged.mockRestore();
});

function loggedText() {
  return logged.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
}

describe("describeMcpError", () => {
  it("names the error class and a Prisma code, never the message", () => {
    expect(describeMcpError(new FakePrismaError())).toBe("PrismaClientKnownRequestError P2024");
    expect(describeMcpError(new TypeError(SECRET))).toBe("TypeError");
    expect(describeMcpError(Object.assign(new Error(SECRET), { code: "ECONNREFUSED" }))).toBe("Error");
    expect(describeMcpError(Object.assign(new Error("x"), { name: SECRET }))).toBe("Error");
    expect(describeMcpError(SECRET)).toBe("non-error value");
  });
});

describe("MCP failures before the SDK", () => {
  it("answers a failing credential check, limiter or settings read in the JSON-RPC shape", async () => {
    const steps = [
      () => mocks.authenticate.mockRejectedValueOnce(new FakePrismaError()),
      () => mocks.rateLimit.mockRejectedValueOnce(new Error(SECRET)),
      () => mocks.settings.mockRejectedValueOnce(new FakePrismaError()),
    ];
    for (const fail of steps) {
      fail();
      const response = await rawPost();
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "The request could not be completed.", data: { code: "INTERNAL_ERROR" } },
      });
    }
    expect(loggedText()).toContain("PrismaClientKnownRequestError P2024");
    expect(loggedText()).not.toContain("secret");
  });
});

describe("MCP tool and resource failures", () => {
  it("logs a classifier and counts a failing tool for the API monitor, answering a fixed tool error", async () => {
    mocks.listEvents.mockRejectedValue(new FakePrismaError());
    const client = await connect();
    try {
      const before = monitored();
      const result = await client.callTool({ name: "list_events", arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("INTERNAL_ERROR");
      expect(JSON.stringify(result)).not.toContain("secret");
      const after = monitored();
      expect(after.errors).toBe(before.errors + 1);
      expect(after.total).toBe(before.total + 1);
      expect(after.lastErrorMessage).toBe("MCP tool error");
      expect(loggedText()).toContain("[mcp] tool list_events failed: PrismaClientKnownRequestError P2024");
      expect(loggedText()).not.toContain("secret");

      // A working call is not counted as an error.
      mocks.listEvents.mockResolvedValueOnce({ data: [], pagination: { nextCursor: null } });
      const ok = await client.callTool({ name: "list_events", arguments: {} });
      expect(ok.isError).toBeFalsy();
      expect(monitored().errors).toBe(after.errors);
    } finally {
      await client.close();
    }
  });

  it("logs and counts a failing resource read", async () => {
    mocks.guide.mockRejectedValue(new Error(SECRET));
    const client = await connect();
    try {
      const before = monitored();
      await expect(client.readResource({ uri: MCP_EMAIL_GUIDE_URI })).rejects.toThrow(/could not be completed/);
      expect(monitored().errors).toBe(before.errors + 1);
      expect(loggedText()).toContain("[mcp] resource email-template-guide failed: Error");
      expect(loggedText()).not.toContain("secret");
    } finally {
      await client.close();
    }
  });
});
