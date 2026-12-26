import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));

import { API_PERSONAL_DATA_SCOPES, API_SCOPES, API_WRITE_SCOPES } from "@/lib/api/v1/scopes";
import {
  MCP_RESOURCE_USAGE_KEY,
  MCP_TOOLS,
  MCP_TOOL_GROUPS,
  MCP_TOOL_GROUP_DEFINITIONS,
  MCP_TOOL_NAMES,
  allowedMcpToolGroups,
  mcpToolsInGroup,
  visibleMcpTools,
} from "@/lib/mcp/tools";
import { isAllowedMcpOrigin, mcpHttpError, mcpMethodNotAllowed, readMcpBody } from "@/lib/mcp/handler";
import { toolError, toolSuccess } from "@/lib/mcp/server";
import { widensMcpAccess } from "@/lib/core/mcpSettings";
import { mcpUsageCutoff, utcDay } from "@/lib/mcp/usage";
import { AGENT_EMAIL_GUIDE_PATH } from "@/lib/emailTemplates/agentGuide";

const root = resolve(import.meta.dirname, "../..");

describe("MCP tool catalogue", () => {
  it("gives every tool a known group, a read or write scope other than mcp:use, a title and a description", () => {
    for (const name of MCP_TOOL_NAMES) {
      const tool = MCP_TOOLS[name];
      expect(name).toMatch(/^[a-z][a-z_]+$/);
      expect(MCP_TOOL_GROUPS).toContain(tool.group);
      expect(API_SCOPES).toContain(tool.scope);
      expect(tool.scope).not.toBe("mcp:use");
      // Tools that change data need a write scope; every other tool a read scope.
      if (tool.access === "write") expect(API_WRITE_SCOPES as readonly string[], name).toContain(tool.scope);
      else expect(tool.scope, name).toMatch(/:read$/);
      expect(tool.title.trim()).not.toBe("");
      expect(tool.description.trim()).toMatch(/\.$/);
    }
    expect(Object.keys(MCP_TOOLS).sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });

  it("puts every tool in exactly one group and leaves no group empty", () => {
    const grouped = MCP_TOOL_GROUPS.flatMap((group) => mcpToolsInGroup(group));
    expect(grouped.sort()).toEqual([...MCP_TOOL_NAMES].sort());
    for (const group of MCP_TOOL_GROUPS) expect(mcpToolsInGroup(group).length, group).toBeGreaterThan(0);
  });

  it("marks a group as personal data exactly when one of its tools needs a personal data scope", () => {
    for (const group of MCP_TOOL_GROUPS) {
      const personal = mcpToolsInGroup(group).some((name) => (API_PERSONAL_DATA_SCOPES as readonly string[]).includes(MCP_TOOLS[name].scope) && MCP_TOOLS[name].scope !== "programme:read");
      expect(MCP_TOOL_GROUP_DEFINITIONS[group].personalData, group).toBe(personal);
    }
  });

  it("shows a tool only when its group is allowed and the credential holds its scope", () => {
    const everything = new Set(API_SCOPES);
    expect(visibleMcpTools(everything, MCP_TOOL_GROUPS)).toEqual([...MCP_TOOL_NAMES]);
    expect(visibleMcpTools(everything, [])).toEqual([]);
    expect(visibleMcpTools(new Set(["mcp:use"]), MCP_TOOL_GROUPS)).toEqual([]);
    expect(visibleMcpTools(new Set(["events:read", "checkins:read"]), ["events"])).toEqual(["list_events", "get_event"]);
    expect(visibleMcpTools(new Set(["events:read", "checkins:read"]), ["events", "check_ins"])).toEqual(["list_events", "get_event", "list_check_ins"]);
    for (const name of MCP_TOOL_NAMES) {
      const tool = MCP_TOOLS[name];
      const withoutScope = new Set([...everything].filter((scope) => scope !== tool.scope));
      expect(visibleMcpTools(withoutScope, MCP_TOOL_GROUPS), name).not.toContain(name);
      expect(visibleMcpTools(everything, MCP_TOOL_GROUPS.filter((group) => group !== tool.group)), name).not.toContain(name);
    }
  });

  it("keeps only known groups from a stored list, once each, in catalogue order", () => {
    expect(allowedMcpToolGroups(["check_ins", "payments", "events", "events", 7, null])).toEqual(["events", "check_ins"]);
    expect(allowedMcpToolGroups(null)).toEqual([]);
    expect(allowedMcpToolGroups([])).toEqual([]);
  });

  it("uses usage keys the McpUsageDay CHECK accepts", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270208190000_mcp_server/migration.sql"), "utf8");
    const pattern = /"tool" ~ '([^']+)'/.exec(sql)?.[1];
    expect(pattern).toBeTruthy();
    for (const key of [...MCP_TOOL_NAMES, MCP_RESOURCE_USAGE_KEY]) expect(new RegExp(pattern!).test(key), key).toBe(true);
  });
});

describe("MCP settings rule", () => {
  const on = (toolGroups: Array<(typeof MCP_TOOL_GROUPS)[number]>) => ({ enabled: true, toolGroups });
  const off = (toolGroups: Array<(typeof MCP_TOOL_GROUPS)[number]> = []) => ({ enabled: false, toolGroups });

  it("needs a fresh sign-in only when assistants get more than they had", () => {
    expect(widensMcpAccess(off(), on([]))).toBe(true);
    expect(widensMcpAccess(off(["events"]), on(["events"]))).toBe(true);
    expect(widensMcpAccess(on(["events"]), on(["events", "registrations"]))).toBe(true);
    expect(widensMcpAccess(on(["events", "registrations"]), on(["events"]))).toBe(false);
    expect(widensMcpAccess(on(["events"]), on(["events"]))).toBe(false);
    expect(widensMcpAccess(on(["events"]), off(["events", "registrations", "check_ins"]))).toBe(false);
    expect(widensMcpAccess(off(), off(["check_ins"]))).toBe(false);
  });
});

describe("MCP HTTP boundary", () => {
  const original = { base: process.env.NEXT_PUBLIC_BASE_URL, env: process.env.NODE_ENV };
  afterEach(() => {
    if (original.base === undefined) delete process.env.NEXT_PUBLIC_BASE_URL;
    else process.env.NEXT_PUBLIC_BASE_URL = original.base;
    vi.unstubAllEnvs();
  });

  it("accepts no Origin and the instance's own, and refuses any other", () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.org";
    expect(isAllowedMcpOrigin(null, "https://events.example.org/api/mcp")).toBe(true);
    expect(isAllowedMcpOrigin("https://events.example.org", "https://events.example.org/api/mcp")).toBe(true);
    expect(isAllowedMcpOrigin("https://evil.example", "https://events.example.org/api/mcp")).toBe(false);
    expect(isAllowedMcpOrigin("https://events.example.org.evil.example", "https://events.example.org/api/mcp")).toBe(false);
    expect(isAllowedMcpOrigin("null", "https://events.example.org/api/mcp")).toBe(false);
    // In production the request's own host is not trusted on its own.
    process.env.NEXT_PUBLIC_BASE_URL = "not a url";
    expect(isAllowedMcpOrigin("https://internal.example", "https://internal.example/api/mcp")).toBe(false);
  });

  it("accepts the request's own origin outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    delete process.env.NEXT_PUBLIC_BASE_URL;
    expect(isAllowedMcpOrigin("http://localhost:3000", "http://localhost:3000/api/mcp")).toBe(true);
    expect(isAllowedMcpOrigin("http://localhost:4000", "http://localhost:3000/api/mcp")).toBe(false);
  });

  it("reads a bounded JSON body", async () => {
    const post = (body: string, headers: Record<string, string> = {}) => new Request("https://yuyu.test/api/mcp", { method: "POST", body, headers });
    await expect(readMcpBody(post('{"jsonrpc":"2.0"}'))).resolves.toEqual({ ok: true, value: { jsonrpc: "2.0" } });
    await expect(readMcpBody(post("{nope"))).resolves.toMatchObject({ ok: false, status: 400, jsonRpcCode: -32700 });
    await expect(readMcpBody(post("x".repeat(65), {}), 64)).resolves.toMatchObject({ ok: false, status: 413 });
    await expect(readMcpBody(post("{}", { "content-length": "999999999" }), 64)).resolves.toMatchObject({ ok: false, status: 413 });
    await expect(readMcpBody(new Request("https://yuyu.test/api/mcp", { method: "POST" }))).resolves.toMatchObject({ ok: false, status: 400 });
  });

  it("answers refusals in the JSON-RPC shape with the API code, never caching them", async () => {
    const unauthorised = mcpHttpError("INVALID_CREDENTIAL", 401);
    expect(unauthorised.headers.get("www-authenticate")).toBe('Bearer realm="Yuyu MCP"');
    expect(unauthorised.headers.get("cache-control")).toBe("no-store");
    await expect(unauthorised.json()).resolves.toEqual({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "A valid API credential or access token is required.", data: { code: "INVALID_CREDENTIAL" } } });
    const scope = mcpHttpError("INSUFFICIENT_SCOPE", 403);
    expect(scope.headers.get("www-authenticate")).toMatch(/error="insufficient_scope", scope="mcp:use"/);
    const limited = mcpHttpError("RATE_LIMITED", 429, { retryAfter: 60 });
    expect(limited.headers.get("retry-after")).toBe("60");
    const method = mcpMethodNotAllowed();
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("POST");
  });

  it("returns tool errors with a fixed message and tool results as JSON text and structured content", () => {
    const error = toolError("INTERNAL_ERROR");
    expect(error).toEqual({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "The request could not be completed." } }) }] });
    const success = toolSuccess({ data: [], pagination: { nextCursor: null } });
    expect(success.structuredContent).toEqual({ data: [], pagination: { nextCursor: null } });
    expect(JSON.parse((success.content[0] as { text: string }).text)).toEqual(success.structuredContent);
  });
});

describe("MCP usage days", () => {
  it("counts by UTC day and keeps 90 days", () => {
    expect(utcDay(new Date("2030-03-01T23:30:00-05:00"))).toBe("2030-03-02");
    expect(mcpUsageCutoff(new Date("2030-03-01T12:00:00.000Z"))).toEqual(new Date("2029-12-01T00:00:00.000Z"));
  });
});

describe("MCP wiring", () => {
  it("adds two new tables only, cascading with the organisation", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270208190000_mcp_server/migration.sql"), "utf8");
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!OrganisationMcpSettings"|McpUsageDay")/);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(sql).not.toMatch(/CREATE TYPE|ALTER TYPE/);
    expect(sql).toContain('"enabled" BOOLEAN NOT NULL DEFAULT false');
    expect(sql.match(/REFERENCES "Organisation"\("id"\) ON DELETE CASCADE/g)).toHaveLength(2);
  });

  it("ships the agent email guide with the standalone server", () => {
    expect(readFileSync(resolve(root, "next.config.ts"), "utf8")).toMatch(/"\/api\/mcp": \["\.\/docs\/agents\/email-templates\.md"\]/);
    // A literal path the build can trace, naming the 8.1 guide's file.
    expect(readFileSync(resolve(root, "lib/mcp/resources.ts"), "utf8")).toContain(`path.join(process.cwd(), "${AGENT_EMAIL_GUIDE_PATH}")`);
  });

  it("serves only POST, with GET and DELETE answered 405", () => {
    const route = readFileSync(resolve(root, "app/api/mcp/route.ts"), "utf8");
    expect(route).toMatch(/export const POST/);
    expect(route).toMatch(/export function GET/);
    expect(route).toMatch(/export function DELETE/);
    // Besides the endpoint, only the OAuth authorization server's routes (docs/MCP.md).
    expect(readdirSync(resolve(root, "app/api/mcp")).sort()).toEqual(["oauth", "route.ts"]);
    expect(readdirSync(resolve(root, "app/api/mcp/oauth")).sort()).toEqual(["register", "revoke", "token"]);
  });

  it("documents every tool in docs/MCP.md and the help article", () => {
    const doc = readFileSync(resolve(root, "docs/MCP.md"), "utf8");
    const help = readFileSync(resolve(root, "content/help/developers/ai-assistants.mdx"), "utf8");
    for (const name of MCP_TOOL_NAMES) {
      expect(doc, name).toContain(`\`${name}\``);
      expect(help, name).toContain(`\`${name}\``);
      expect(doc, `${name} scope`).toMatch(new RegExp(`\\| \`${name}\` \\| [^|]+ \\| \`${MCP_TOOLS[name].scope.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``));
    }
    for (const group of MCP_TOOL_GROUPS) expect(doc, group).toContain(`\`${group}\``);
  });
});
