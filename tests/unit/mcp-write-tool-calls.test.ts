import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

/*
 * Every part B tool through the MCP SDK against mocked cores (docs/MCP.md
 * "Tools, part B"): each tool forwards the API's method, path and body to
 * the idempotency store and the matching API write, keeps the path ids and
 * the key out of the body, and turns refusals, replays, rate limits and
 * thrown errors into the documented results. The database behaviour of the
 * same tools is covered in tests/integration/mcp-write-tools.db.test.ts.
 */

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));

const mocks = vi.hoisted(() => ({
  allow: vi.fn(),
  reset: vi.fn(),
  idempotent: vi.fn(),
  retryAfter: vi.fn(),
  writes: {
    createApiEvent: vi.fn(),
    updateApiEvent: vi.fn(),
    publishApiEvent: vi.fn(),
    createApiRegistration: vi.fn(),
    decideApiRegistration: vi.fn(),
    cancelApiRegistration: vi.fn(),
    checkInApiRegistration: vi.fn(),
    undoApiCheckIn: vi.fn(),
  },
  saveDraft: vi.fn(),
  prisma: {
    organisation: { findUnique: vi.fn() },
    organisationEmailTemplate: { findMany: vi.fn(), findUnique: vi.fn() },
    organisationEmailTemplateDraft: { findMany: vi.fn(), findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: mocks.allow,
  rateLimitResetSeconds: mocks.reset,
}));
vi.mock("@/lib/api/v1/idempotency", () => ({ performIdempotentWrite: mocks.idempotent }));
vi.mock("@/lib/api/v1/writes", () => ({ ...mocks.writes, writeRetryAfterSeconds: mocks.retryAfter }));
vi.mock("@/lib/core/emailTemplateDrafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/core/emailTemplateDrafts")>()),
  saveEmailTemplateDraftForActor: mocks.saveDraft,
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));

import { API_SCOPES } from "@/lib/api/v1/scopes";
import { writeError } from "@/lib/api/v1/writeResults";
import { writeRequestDigest } from "@/lib/api/v1/idempotencyKey";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import { buildMcpServer } from "@/lib/mcp/server";
import { MCP_TOOL_GROUPS } from "@/lib/mcp/tools";
import { MCP_REPLAYED_META, MCP_RETRY_AFTER_META } from "@/lib/mcp/writeTools";
import { standardContentPreset } from "@/lib/emailTemplates/presets";

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown>; _meta?: Record<string, unknown> };

const used: string[] = [];
const failed: string[] = [];
let client: Client;

async function connect() {
  const server = buildMcpServer({
    organisationId: "org_1",
    apiClientId: "client_1",
    scopes: new Set(API_SCOPES),
    toolGroups: [...MCP_TOOL_GROUPS],
    onUse: (name) => { used.push(name); },
    onFailure: (name) => { failed.push(name); },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const connection = new Client({ name: "yuyu-unit-test", version: "1.0.0" });
  await Promise.all([server.connect(serverSide), connection.connect(clientSide)]);
  return connection;
}

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function errorCode(result: ToolResult): string {
  expect(result.isError).toBe(true);
  return (JSON.parse(result.content[0]!.text!) as { error: { code: string } }).error.code;
}

const KEY = "key-1";
const EVENT = { title: "Launch", description: "All welcome.", startDateTime: "2027-03-01T10:00", endDateTime: "2027-03-01T12:00", timezone: "Asia/Kolkata" };

beforeEach(async () => {
  vi.clearAllMocks();
  used.length = 0;
  failed.length = 0;
  mocks.allow.mockResolvedValue(true);
  mocks.reset.mockResolvedValue(12);
  mocks.retryAfter.mockResolvedValue(null);
  mocks.idempotent.mockImplementation(async (_claim: unknown, run: () => Promise<unknown>) => ({ outcome: await run(), replayed: false, retryAfter: null }));
  for (const write of Object.values(mocks.writes)) write.mockResolvedValue(writeError("RESOURCE_NOT_FOUND"));
  mocks.prisma.organisation.findUnique.mockResolvedValue({ slug: "acme" });
  mocks.prisma.organisationEmailTemplate.findMany.mockResolvedValue([]);
  mocks.prisma.organisationEmailTemplate.findUnique.mockResolvedValue(null);
  mocks.prisma.organisationEmailTemplateDraft.findMany.mockResolvedValue([]);
  mocks.prisma.organisationEmailTemplateDraft.findUnique.mockResolvedValue(null);
  client = await connect();
});

afterEach(async () => {
  await client.close();
});

describe("MCP write tool calls", () => {
  const cases: Array<{ tool: string; args: Record<string, unknown>; method: string; path: string; body: Record<string, unknown>; core: keyof typeof mocks.writes; coreArgs: unknown[] }> = [
    { tool: "create_draft_event", args: EVENT, method: "POST", path: "/api/v1/events", body: EVENT, core: "createApiEvent", coreArgs: [EVENT] },
    { tool: "update_draft_event", args: { eventId: "ev_1", title: "New title" }, method: "PATCH", path: "/api/v1/events/ev_1", body: { title: "New title" }, core: "updateApiEvent", coreArgs: ["ev_1", { title: "New title" }] },
    { tool: "publish_event", args: { eventId: "ev_1" }, method: "POST", path: "/api/v1/events/ev_1/publish", body: {}, core: "publishApiEvent", coreArgs: ["ev_1", {}] },
    { tool: "create_registration", args: { eventId: "ev_1", name: "Ada", email: "ada@example.test" }, method: "POST", path: "/api/v1/events/ev_1/registrations", body: { name: "Ada", email: "ada@example.test" }, core: "createApiRegistration", coreArgs: ["ev_1", { name: "Ada", email: "ada@example.test" }] },
    { tool: "approve_registration", args: { eventId: "ev_1", registrationId: "r_1", notify: true }, method: "POST", path: "/api/v1/events/ev_1/registrations/r_1/approve", body: { notify: true }, core: "decideApiRegistration", coreArgs: ["approve", "ev_1", "r_1", { notify: true }] },
    { tool: "reject_registration", args: { eventId: "ev_1", registrationId: "r_1" }, method: "POST", path: "/api/v1/events/ev_1/registrations/r_1/reject", body: {}, core: "decideApiRegistration", coreArgs: ["reject", "ev_1", "r_1", {}] },
    { tool: "promote_from_waitlist", args: { eventId: "ev_1", registrationId: "r_1" }, method: "POST", path: "/api/v1/events/ev_1/registrations/r_1/promote", body: {}, core: "decideApiRegistration", coreArgs: ["promote", "ev_1", "r_1", {}] },
    { tool: "cancel_registration", args: { eventId: "ev_1", registrationId: "r_1", withChildren: true }, method: "POST", path: "/api/v1/events/ev_1/registrations/r_1/cancel", body: { withChildren: true }, core: "cancelApiRegistration", coreArgs: ["ev_1", "r_1", { withChildren: true }] },
    { tool: "check_in", args: { eventId: "ev_1", registrationId: "r_1", day: "2027-03-01" }, method: "POST", path: "/api/v1/events/ev_1/registrations/r_1/check-in", body: { day: "2027-03-01" }, core: "checkInApiRegistration", coreArgs: ["ev_1", "r_1", { day: "2027-03-01" }] },
    { tool: "undo_check_in", args: { eventId: "ev_1", registrationId: "r_1" }, method: "POST", path: "/api/v1/events/ev_1/registrations/r_1/undo-check-in", body: {}, core: "undoApiCheckIn", coreArgs: ["ev_1", "r_1", {}] },
  ];

  it.each(cases)("$tool fingerprints the API request and calls its write for the client", async ({ tool, args, method, path, body, core, coreArgs }) => {
    const result = await call(tool, { ...args, idempotencyKey: KEY });
    expect(errorCode(result)).toBe("RESOURCE_NOT_FOUND");
    expect(mocks.allow).toHaveBeenCalledWith("apiWrite", apiClientRateLimitKey("client_1"));
    expect(mocks.idempotent).toHaveBeenCalledWith({ apiClientId: "client_1", key: KEY, requestHash: writeRequestDigest(method, path, body) }, expect.any(Function));
    expect(mocks.writes[core]).toHaveBeenCalledWith({ apiClientId: "client_1", organisationId: "org_1", scopes: expect.any(Set) }, ...coreArgs);
    expect(used).toEqual([tool]);
    expect(failed).toEqual([]);
  });

  it("marks a replay and passes the API's success body on", async () => {
    const body = { data: { id: "r_1", cancelled: true, childrenCancelled: 0 } };
    mocks.idempotent.mockResolvedValueOnce({ outcome: { status: 200, body }, replayed: true, retryAfter: null });
    const result = await call("cancel_registration", { eventId: "ev_1", registrationId: "r_1", idempotencyKey: KEY });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(body);
    expect(result._meta?.[MCP_REPLAYED_META]).toBe(true);
    expect(mocks.retryAfter).not.toHaveBeenCalled();
  });

  it("refuses past the write limit with the window left, and claims no key", async () => {
    mocks.allow.mockResolvedValueOnce(false);
    const result = await call("publish_event", { eventId: "ev_1", idempotencyKey: KEY });
    expect(errorCode(result)).toBe("RATE_LIMITED");
    expect(result._meta?.[MCP_RETRY_AFTER_META]).toBe(12);
    expect(mocks.reset).toHaveBeenCalledWith("apiWrite", apiClientRateLimitKey("client_1"));
    expect(result.content[1]!.text).toMatch(/same idempotencyKey, after 12 seconds/);
    expect(mocks.idempotent).not.toHaveBeenCalled();
  });

  it("passes on the core's retry time for a retryable refusal", async () => {
    mocks.writes.createApiRegistration.mockResolvedValueOnce(writeError("RATE_LIMITED"));
    mocks.retryAfter.mockResolvedValueOnce(40);
    const result = await call("create_registration", { eventId: "ev_1", name: "Ada", email: "ada@example.test", idempotencyKey: KEY });
    expect(result._meta?.[MCP_RETRY_AFTER_META]).toBe(40);
  });

  it("answers a thrown error with a fixed INTERNAL_ERROR and counts the failure", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.idempotent.mockRejectedValueOnce(new Error("SELECT secret"));
    const result = await call("check_in", { eventId: "ev_1", registrationId: "r_1", idempotencyKey: KEY });
    expect(errorCode(result)).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(failed).toEqual(["check_in"]);
    logged.mockRestore();
  });

  it("counts a 5xx outcome other than BUSY as a failure", async () => {
    mocks.writes.undoApiCheckIn.mockResolvedValueOnce(writeError("INTERNAL_ERROR"));
    await call("undo_check_in", { eventId: "ev_1", registrationId: "r_1", idempotencyKey: KEY });
    expect(failed).toEqual(["undo_check_in"]);
  });
});

describe("MCP email template tool calls", () => {
  it("lists the kinds with the organisation's state", async () => {
    mocks.prisma.organisationEmailTemplate.findMany.mockResolvedValueOnce([{ kind: "registration-confirmed" }]);
    mocks.prisma.organisationEmailTemplateDraft.findMany.mockResolvedValueOnce([{ kind: "layout", updatedAt: new Date("2027-01-01T00:00:00Z") }]);
    const result = await call("list_email_template_kinds", {});
    const data = (result.structuredContent as { data: Array<{ id: string; customised: boolean; draftSavedAt: string | null }> }).data;
    expect(data[0]).toMatchObject({ id: "layout", draftSavedAt: "2027-01-01T00:00:00.000Z" });
    expect(data.find((kind) => kind.id === "registration-confirmed")).toMatchObject({ customised: true, draftSavedAt: null });
  });

  it("reads a template with its saved version, draft and Standard preset", async () => {
    const at = new Date("2027-01-02T00:00:00Z");
    mocks.prisma.organisationEmailTemplate.findUnique.mockResolvedValueOnce({ subject: "Hi", html: "<p>Saved</p>", accentColor: null, updatedAt: at });
    mocks.prisma.organisationEmailTemplateDraft.findUnique.mockResolvedValueOnce({ subject: "Hey", html: "<p>Draft</p>", accentColor: null, updatedAt: at });
    const result = await call("get_email_template", { kind: "registration-confirmed" });
    expect(result.structuredContent).toMatchObject({ data: { kind: "registration-confirmed", saved: { html: "<p>Saved</p>" }, draft: { html: "<p>Draft</p>", savedAt: at.toISOString() } } });
    const layout = await call("get_email_template", { kind: "layout" });
    expect(layout.structuredContent).toMatchObject({ data: { kind: "layout", saved: null, draft: null, standard: { subject: null } } });
  });

  it("checks a template, names misplaced fields and rate limits with a plain retry hint", async () => {
    const standard = standardContentPreset("registration-confirmed");
    const good = await call("validate_email_template", { kind: "registration-confirmed", html: standard.html, subject: standard.subject });
    expect(good.structuredContent).toMatchObject({ data: { kind: "registration-confirmed", ok: true } });
    expect(errorCode(await call("validate_email_template", { kind: "layout", html: "<p>{{content}}</p>", subject: "No" }))).toBe("INVALID_REQUEST");
    expect(errorCode(await call("validate_email_template", { kind: "registration-confirmed", html: standard.html, accentColor: "#112233" }))).toBe("INVALID_REQUEST");
    mocks.allow.mockResolvedValueOnce(false);
    const limited = await call("validate_email_template", { kind: "registration-confirmed", html: standard.html });
    expect(errorCode(limited)).toBe("RATE_LIMITED");
    expect(mocks.reset).toHaveBeenCalledWith("emailTemplatePreview", apiClientRateLimitKey("client_1"));
    expect(limited.content[1]!.text).toBe("Retry after 12 seconds.");
  });

  it("saves a draft as the API client and never marks it active", async () => {
    mocks.saveDraft.mockResolvedValueOnce({ ok: true, data: { id: "d_1", kind: "registration-confirmed", savedAt: "2027-01-03T00:00:00.000Z", issues: [{ severity: "warning", message: "Careful" }], fullDocument: false } });
    const result = await call("save_email_template_draft", { kind: "registration-confirmed", html: "<p>{{greeting}}</p>", idempotencyKey: KEY });
    expect(result.structuredContent).toEqual({ data: { kind: "registration-confirmed", savedAt: "2027-01-03T00:00:00.000Z", active: false, fullDocument: false, issues: [{ severity: "warning", message: "Careful", line: null }], editorPath: "/dashboard/acme/settings/email-templates/registration-confirmed" } });
    expect(mocks.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ kind: "apiClient", apiClientId: "client_1", organisationId: "org_1" }), { organisationSlug: "acme", kind: "registration-confirmed", html: "<p>{{greeting}}</p>" });
    expect(mocks.idempotent).toHaveBeenCalledWith(expect.objectContaining({ requestHash: writeRequestDigest("MCP", "save_email_template_draft", { kind: "registration-confirmed", html: "<p>{{greeting}}</p>" }) }), expect.any(Function));
  });

  it.each([
    [{ ok: false, error: "No.", code: "FORBIDDEN" }, "INSUFFICIENT_SCOPE"],
    [{ ok: false, error: "No.", code: "INSUFFICIENT_SCOPE" }, "INSUFFICIENT_SCOPE"],
    [{ ok: false, error: "Slow down.", code: "RATE_LIMITED" }, "RATE_LIMITED"],
    [{ ok: false, error: "Gone.", code: "NOT_FOUND" }, "RESOURCE_NOT_FOUND"],
    [{ ok: false, error: "Fix it.", code: "INVALID_TEMPLATE", issues: [{ severity: "error", message: "Missing value", line: 2 }, { severity: "warning", message: "Hmm" }] }, "INVALID_REQUEST"],
    [{ ok: false, error: "Odd." }, "INTERNAL_ERROR"],
  ])("maps a refused draft save (%j) to %s", async (failure, code) => {
    mocks.saveDraft.mockResolvedValueOnce(failure);
    const result = await call("save_email_template_draft", { kind: "registration-confirmed", html: "<p>x</p>", idempotencyKey: KEY });
    expect(errorCode(result)).toBe(code);
    if (code === "INVALID_REQUEST") expect(result.content[0]!.text).toContain("Line 2: Missing value");
  });

  it("refuses a draft for a missing organisation or a misplaced field without saving", async () => {
    mocks.prisma.organisation.findUnique.mockResolvedValueOnce(null);
    expect(errorCode(await call("save_email_template_draft", { kind: "registration-confirmed", html: "<p>x</p>", idempotencyKey: KEY }))).toBe("RESOURCE_NOT_FOUND");
    expect(errorCode(await call("save_email_template_draft", { kind: "layout", html: "<p>{{content}}</p>", subject: "No", idempotencyKey: "key-2" }))).toBe("INVALID_REQUEST");
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it("answers a failing read with a fixed INTERNAL_ERROR", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.prisma.organisationEmailTemplate.findMany.mockRejectedValueOnce(new Error("SELECT secret"));
    const result = await call("list_email_template_kinds", {});
    expect(errorCode(result)).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(failed).toEqual(["list_email_template_kinds"]);
    logged.mockRestore();
  });
});
