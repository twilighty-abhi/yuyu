import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));

import { API_PERSONAL_DATA_SCOPES, API_SCOPES, API_SCOPE_DESCRIPTIONS, API_WRITE_SCOPES } from "@/lib/api/v1/scopes";
import { writeError } from "@/lib/api/v1/writeResults";
import { MCP_TOOLS, MCP_TOOL_GROUPS, MCP_TOOL_GROUP_DEFINITIONS, MCP_TOOL_NAMES, isMcpWriteTool, mcpToolsInGroup } from "@/lib/mcp/tools";
import { mcpToolsFor } from "@/lib/mcp/server";
import { MCP_REPLAYED_META, MCP_RETRY_AFTER_META, idempotencyKeySchema, runMcpTool, writeOutcomeResult, writeToolError } from "@/lib/mcp/writeTools";
import { checkEmailTemplateDraft, normaliseDraftContent } from "@/lib/core/emailTemplateDrafts";
import { standardContentPreset } from "@/lib/emailTemplates/presets";

const root = resolve(import.meta.dirname, "../..");
const everything = new Set<string>(API_SCOPES);

describe("MCP write tools catalogue", () => {
  it("puts every tool that changes data in a group that says so, and no read tool in one that reads only", () => {
    for (const group of MCP_TOOL_GROUPS) {
      const writes = mcpToolsInGroup(group).filter((name) => isMcpWriteTool(name));
      expect(MCP_TOOL_GROUP_DEFINITIONS[group].changesData, group).toBe(writes.length > 0);
    }
    // The read groups keep reading only, so an organisation that allowed them never starts allowing changes.
    for (const group of ["events", "registrations", "check_ins", "email_templates"] as const) {
      expect(mcpToolsInGroup(group).some((name) => isMcpWriteTool(name)), group).toBe(false);
    }
  });

  it("keeps reading and checking email templates apart from saving drafts", () => {
    expect(mcpToolsInGroup("email_templates")).toEqual(["list_email_template_kinds", "get_email_template", "validate_email_template"]);
    expect(mcpToolsInGroup("email_template_changes")).toEqual(["save_email_template_draft"]);
    expect(MCP_TOOL_GROUP_DEFINITIONS.email_templates.changesData).toBe(false);
    expect(MCP_TOOL_GROUP_DEFINITIONS.email_template_changes.changesData).toBe(true);
    expect(MCP_TOOL_GROUPS.at(-1)).toBe("email_template_changes");
  });

  it("gives every write tool a write scope, a destructive flag and an idempotency note", () => {
    const writes = MCP_TOOL_NAMES.filter((name) => isMcpWriteTool(name));
    expect(writes.sort()).toEqual([
      "approve_registration", "cancel_registration", "check_in", "create_draft_event", "create_registration", "promote_from_waitlist",
      "publish_event", "reject_registration", "save_email_template_draft", "undo_check_in", "update_draft_event",
    ]);
    for (const name of writes) {
      const tool = MCP_TOOLS[name];
      expect(API_WRITE_SCOPES as readonly string[], name).toContain(tool.scope);
      expect(typeof tool.destructive, name).toBe("boolean");
      expect(tool.description, name).toMatch(/idempotencyKey/);
    }
    // Only tools that add something new are not destructive.
    expect(writes.filter((name) => MCP_TOOLS[name].destructive === false).sort()).toEqual(["create_draft_event", "create_registration"]);
    // Only tools with a notify argument can email a guest.
    expect(writes.filter((name) => MCP_TOOLS[name].sendsEmail).sort()).toEqual(["approve_registration", "create_registration", "promote_from_waitlist", "reject_registration"]);
  });

  it("offers tools that change data only to an API client", () => {
    const allGroups = [...MCP_TOOL_GROUPS];
    const forClient = mcpToolsFor({ scopes: everything, toolGroups: allGroups, apiClientId: "client_1" });
    const withoutClient = mcpToolsFor({ scopes: everything, toolGroups: allGroups });
    expect(forClient).toEqual([...MCP_TOOL_NAMES]);
    expect(withoutClient).toEqual(MCP_TOOL_NAMES.filter((name) => !isMcpWriteTool(name)));
    expect(withoutClient).toContain("validate_email_template");
    expect(withoutClient).not.toContain("save_email_template_draft");
  });

  it("adds email template scopes that are described, not personal data, and come in the right order", () => {
    expect(API_SCOPES).toContain("email_templates:read");
    expect(API_WRITE_SCOPES).toContain("email_templates:write");
    expect(API_SCOPE_DESCRIPTIONS["email_templates:write"]).toMatch(/Never changes the emails/);
    expect(API_PERSONAL_DATA_SCOPES as readonly string[]).not.toContain("email_templates:read");
    expect(API_SCOPES.slice(-API_WRITE_SCOPES.length)).toEqual([...API_WRITE_SCOPES]);
  });
});

describe("MCP write results", () => {
  it("returns a success as structured content and JSON text, marking replays", () => {
    const body = { data: { id: "r1", status: "CONFIRMED", notified: false } };
    const fresh = writeOutcomeResult({ status: 201, body });
    expect(fresh).toEqual({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
    const replayed = writeOutcomeResult({ status: 201, body }, { replayed: true });
    expect(replayed._meta).toEqual({ [MCP_REPLAYED_META]: true });
  });

  it("returns a refusal as a tool error with the API's body, and a retry hint when one applies", () => {
    const refused = writeOutcomeResult(writeError("PASS_REQUIRED"));
    expect(refused.isError).toBe(true);
    expect(JSON.parse((refused.content[0] as { text: string }).text)).toMatchObject({ error: { code: "PASS_REQUIRED" } });
    expect(refused.structuredContent).toBeUndefined();
    const limited = writeToolError("RATE_LIMITED", 60);
    expect(limited._meta).toEqual({ [MCP_RETRY_AFTER_META]: 60 });
    expect((limited.content[1] as { text: string }).text).toMatch(/same idempotencyKey, after 60 seconds/);
    expect(JSON.stringify(writeToolError("INTERNAL_ERROR"))).toContain("The request could not be completed.");
  });

  it("asks a tool without an idempotency key for a plain retry after the bucket's remaining window", async () => {
    const plain = writeOutcomeResult(writeError("RATE_LIMITED"), { retryAfter: 17, keyed: false });
    expect(plain._meta).toEqual({ [MCP_RETRY_AFTER_META]: 17 });
    expect((plain.content[1] as { text: string }).text).toBe("Retry after 17 seconds.");
    expect(JSON.stringify(plain)).not.toMatch(/idempotencyKey/);

    const used: string[] = [];
    const limited = await runMcpTool("validate_email_template", { organisationId: "org_1", scopes: new Set<string>(), toolGroups: [], onUse: (name: string) => { used.push(name); } },
      async () => writeError("RATE_LIMITED"), { retryAfter: async () => 23 });
    expect(used).toEqual(["validate_email_template"]);
    expect(limited.isError).toBe(true);
    expect(limited._meta).toEqual({ [MCP_RETRY_AFTER_META]: 23 });
    expect((limited.content[1] as { text: string }).text).toBe("Retry after 23 seconds.");
    expect(JSON.stringify(limited)).not.toMatch(/idempotencyKey/);

    const fine = await runMcpTool("get_email_template", { organisationId: "org_1", scopes: new Set<string>(), toolGroups: [] }, async () => ({ status: 200, body: { data: {} } }), { retryAfter: async () => 23 });
    expect(fine._meta).toBeUndefined();
  });

  it("accepts idempotency keys the API accepts", () => {
    expect(idempotencyKeySchema.safeParse("3f9a2c4e-1b7d-4e8f-9a0b-1c2d3e4f5a6b").success).toBe(true);
    expect(idempotencyKeySchema.safeParse("order-42/retry").success).toBe(true);
    for (const value of ["", "has space", "x".repeat(256), "tab\there", "é"]) expect(idempotencyKeySchema.safeParse(value).success, value).toBe(false);
  });
});

describe("email template drafts", () => {
  it("checks a content email with Yuyu's subject when none is sent, and keeps a colour only for the layout", () => {
    expect(normaliseDraftContent({ kind: "registration-confirmed" })).toEqual({ subject: "RSVP Confirmed: {{event}}", accentColor: null });
    expect(normaliseDraftContent({ kind: "registration-confirmed", subject: "  Hi  ", accentColor: "#112233" })).toEqual({ subject: "Hi", accentColor: null });
    expect(normaliseDraftContent({ kind: "layout", subject: "ignored", accentColor: "#0f766e" })).toEqual({ subject: null, accentColor: "#0F766E" });
  });

  it("runs the same check a save runs", () => {
    const standard = standardContentPreset("registration-confirmed");
    expect(checkEmailTemplateDraft({ kind: "registration-confirmed", html: standard.html, subject: standard.subject })).toMatchObject({ ok: true });
    const missing = checkEmailTemplateDraft({ kind: "registration-confirmed", html: "<p>{{greeting}}</p>" });
    expect(missing.ok).toBe(false);
    expect(missing.issues.some((issue) => issue.severity === "error" && issue.message.includes("{{ticketUrl}}"))).toBe(true);
    // A private link may only be a whole link: appending it to another address is an error.
    const leak = checkEmailTemplateDraft({ kind: "registration-confirmed", html: '<a href="https://example.org/?t={{ticketUrl}}">x</a><a href="{{ticketUrl}}">Ticket</a>' });
    expect(leak.ok).toBe(false);
  });
});

describe("email template drafts migration", () => {
  const sql = readFileSync(resolve(root, "prisma/migrations/20270210040000_email_template_drafts/migration.sql"), "utf8");

  it("adds one new table only, with the saved templates' checks", () => {
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!OrganisationEmailTemplateDraft")/);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    expect(sql).not.toMatch(/CREATE TYPE|ALTER TYPE/);
    expect(sql.match(/CREATE TABLE/g)).toHaveLength(1);
    for (const check of ["kind_shape", "html_length", "subject_length", "accent_shape"]) expect(sql).toContain(`"OrganisationEmailTemplateDraft_${check}"`);
  });

  it("goes with its organisation and keeps the draft when the saving client is deleted", () => {
    expect(sql).toMatch(/"organisationId"\) REFERENCES "Organisation"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/"savedByApiClientId"\) REFERENCES "ApiClient"\("id"\) ON DELETE SET NULL/);
    expect(sql).toContain('CREATE UNIQUE INDEX "OrganisationEmailTemplateDraft_organisationId_kind_key"');
  });

  it("is checked by the production schema verifier", () => {
    const verifier = readFileSync(resolve(root, "scripts/verify-production-schema.mjs"), "utf8");
    expect(verifier).toContain("OrganisationEmailTemplateDraft_savedByApiClientId_fkey:ON DELETE SET NULL");
  });

  it("is never read by delivery", () => {
    for (const file of ["lib/emailTemplates/store.ts", "lib/emailTemplates/render.ts", "lib/outbox.ts"]) {
      expect(readFileSync(resolve(root, file), "utf8"), file).not.toMatch(/organisationEmailTemplateDraft|OrganisationEmailTemplateDraft/);
    }
  });
});
