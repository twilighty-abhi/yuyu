import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentVisibility, EventStatus, MembershipRole, RegistrationMode, RsvpStatus } from "@prisma/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Never let an ambient Redis leak into this suite; the limiter is switched by `limits.allow`.
process.env.REDIS_URL = "";
const deferred = vi.hoisted(() => ({ tasks: [] as Array<() => unknown> }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    deferred.tasks.push(task);
  },
}));
// The settings core reads memberships through lib/permissions, which loads Auth.js; no session is needed here.
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
const limits = vi.hoisted(() => ({ allow: true, buckets: [] as string[] }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async (bucket: string) => {
    limits.buckets.push(bucket);
    return limits.allow;
  },
}));

import { prisma } from "@/lib/db";
import { generateApiCredential } from "@/lib/api/v1/credentials";
import { POST, GET, DELETE } from "@/app/api/mcp/route";
import { updateMcpSettings, MCP_SETTINGS_REAUTH, MCP_SETTINGS_REFUSAL } from "@/lib/core/mcpSettings";
import { loadMcpSettings } from "@/lib/mcp/settings";
import { loadMcpUsage, recordMcpUsage } from "@/lib/mcp/usage";
import { MCP_TOOLS, MCP_TOOL_GROUPS, MCP_TOOL_NAMES, type McpToolGroup, type McpToolName } from "@/lib/mcp/tools";
import { MCP_EMAIL_GUIDE_URI, MCP_EVENTS_URI } from "@/lib/mcp/server";

/*
 * The organisation MCP server (docs/MCP.md) driven by the official MCP
 * client over the Streamable HTTP transport, with the route handler as its
 * fetch. Covers the switch, tool groups and scopes deciding which tools are
 * listed; every tool's wrong-scope and cross-tenant answers; the API DTOs
 * without tokens; HTTP-level refusals; the owner-only settings with the
 * fresh sign-in rule and concurrent saves; and the usage counts.
 */

const suffix = randomUUID().replace(/-/g, "");
const ENDPOINT = "https://yuyu.test/api/mcp";
const GUEST_EMAIL = `mcp-guest-${suffix}@example.test`;
const PHONE = "+441632960077";
let orgA = "";
let orgB = "";
const users: Record<string, string> = {};
const ids: Record<string, string> = {};
const credentials: Record<string, string> = {};
const tokens: string[] = [];

const ALL_READ_SCOPES = [
  "events:read", "series:read", "programme:read", "feedback:read", "registrations:read",
  "participants:answers:read", "participants:contact:read", "participants:attendance:read", "teams:read", "checkins:read",
];
/** The part A read tools; the write and email template tools are covered by mcp-write-tools.db.test.ts. */
const READ_GROUPS: readonly McpToolGroup[] = ["events", "registrations", "check_ins"];
const READ_TOOLS = MCP_TOOL_NAMES.filter((name) => READ_GROUPS.includes(MCP_TOOLS[name].group));
const TOOL_SCOPES = [...new Set(READ_TOOLS.map((name) => MCP_TOOLS[name].scope))];

async function apiClient(name: string, scopes: string[], organisationId = orgA) {
  const created = await prisma.apiClient.create({ data: { organisationId, name, scopes: { create: scopes.map((scope) => ({ scope })) } } });
  const id = `cr${randomUUID().replace(/-/g, "").slice(0, 30)}`;
  const credential = generateApiCredential(id);
  await prisma.apiCredential.create({ data: { id, apiClientId: created.id, name: "Primary", secretHash: credential.secretHash } });
  credentials[name] = credential.token;
  return created.id;
}

async function setSettings(organisationId: string, enabled: boolean, toolGroups: McpToolGroup[]) {
  await prisma.organisationMcpSettings.upsert({ where: { organisationId }, create: { organisationId, enabled, toolGroups }, update: { enabled, toolGroups } });
}

/** The route as the MCP client's fetch: same URL, method, headers and body. */
function routeFetch(extraHeaders: Record<string, string> = {}) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
    const forwarded = new Request(request.url, { method: request.method, headers, body: request.method === "POST" ? await request.text() : undefined });
    if (forwarded.method === "POST") return POST(forwarded);
    if (forwarded.method === "DELETE") return DELETE();
    return GET();
  };
}

async function connect(token: string) {
  const client = new Client({ name: "yuyu-integration-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    fetch: routeFetch(),
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

async function toolNames(token: string) {
  const client = await connect(token);
  try {
    const listed = await client.listTools();
    return listed.tools.map((tool) => tool.name).sort();
  } finally {
    await client.close();
  }
}

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ type: string; text?: string }> };

async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function errorCode(result: ToolResult) {
  expect(result.isError).toBe(true);
  const text = result.content.find((part) => part.type === "text")?.text ?? "";
  try {
    return (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? text;
  } catch {
    return text;
  }
}

async function rawPost(body: unknown, headers: Record<string, string> = {}) {
  return POST(new Request(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

const initializeMessage = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } };

async function flushDeferred() {
  const tasks = deferred.tasks.splice(0);
  for (const task of tasks) await task();
}

/** The arguments that reach organisation A's data for each tool. */
function argsFor(name: McpToolName): Record<string, unknown> {
  switch (name) {
    case "list_events":
    case "list_series":
      return {};
    case "list_series_dates":
      return { seriesId: ids.seriesA };
    case "get_programme":
    case "get_event":
    case "get_feedback_summary":
    case "list_registrations":
    case "list_registration_fields":
    case "get_registration_counts":
    case "list_check_ins":
      return { eventId: ids.eventA };
    case "list_teams":
      return { eventId: ids.teamEventA };
    default:
      throw new Error(`${name} is not a read tool`);
  }
}

/** The same tool pointed at organisation B's ids. */
function crossTenantArgs(name: McpToolName): Record<string, unknown> | null {
  switch (name) {
    case "list_events":
    case "list_series":
      return null;
    case "list_series_dates":
      return { seriesId: ids.seriesB };
    case "list_teams":
      return { eventId: ids.teamEventB };
    default:
      return { eventId: ids.eventB };
  }
}

describe.sequential("MCP server for organisations", () => {
  beforeAll(async () => {
    const [a, b] = await Promise.all([
      prisma.organisation.create({ data: { name: "MCP A", slug: `mcp-a-${suffix}` } }),
      prisma.organisation.create({ data: { name: "MCP B", slug: `mcp-b-${suffix}` } }),
    ]);
    orgA = a.id;
    orgB = b.id;
    for (const [name, role, organisationId] of [
      ["owner", MembershipRole.OWNER, orgA],
      ["admin", MembershipRole.ADMIN, orgA],
      ["member", MembershipRole.MEMBER, orgA],
      ["outsider", null, null],
      ["ownerB", MembershipRole.OWNER, orgB],
    ] as const) {
      const user = await prisma.user.create({ data: { email: `mcp-${name}-${suffix}@example.test`, name: `MCP ${name}` } });
      users[name] = user.id;
      if (role && organisationId) await prisma.membership.create({ data: { userId: user.id, organisationId, role } });
    }

    const base = { startDateTime: new Date("2030-05-01T09:00:00Z"), endDateTime: new Date("2030-05-01T17:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED };
    const [eventA, teamEventA, eventB, teamEventB] = await Promise.all([
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "MCP event A", slug: `mcp-event-a-${suffix}`, capacity: 50 } }),
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "MCP team event A", slug: `mcp-team-a-${suffix}`, registrationMode: RegistrationMode.TEAM, teamMaxSize: 4 } }),
      prisma.event.create({ data: { ...base, organisationId: orgB, title: `MCP tenant B event ${suffix}`, slug: `mcp-event-b-${suffix}` } }),
      prisma.event.create({ data: { ...base, organisationId: orgB, title: "MCP team event B", slug: `mcp-team-b-${suffix}`, registrationMode: RegistrationMode.TEAM, teamMaxSize: 4 } }),
    ]);
    Object.assign(ids, { eventA: eventA.id, teamEventA: teamEventA.id, eventB: eventB.id, teamEventB: teamEventB.id });

    const [seriesA, seriesB] = await Promise.all([
      prisma.eventSeries.create({ data: { organisationId: orgA, title: "MCP series A", slug: `mcp-series-a-${suffix}`, recurrenceRule: "RRULE:FREQ=WEEKLY;COUNT=2", timezone: "UTC", instances: { create: [
        { startDateTime: new Date("2030-06-01T10:00:00Z"), endDateTime: new Date("2030-06-01T11:00:00Z") },
        { startDateTime: new Date("2030-06-08T10:00:00Z"), endDateTime: new Date("2030-06-08T11:00:00Z") },
      ] } } }),
      prisma.eventSeries.create({ data: { organisationId: orgB, title: "MCP series B", slug: `mcp-series-b-${suffix}`, recurrenceRule: "RRULE:FREQ=WEEKLY;COUNT=1", timezone: "UTC", instances: { create: [
        { startDateTime: new Date("2030-06-02T10:00:00Z"), endDateTime: new Date("2030-06-02T11:00:00Z") },
      ] } } }),
    ]);
    Object.assign(ids, { seriesA: seriesA.id, seriesB: seriesB.id });

    const track = await prisma.eventScheduleTrack.create({ data: { eventId: eventA.id, name: "Main hall" } });
    await prisma.eventSession.createMany({ data: [
      { eventId: eventA.id, trackId: track.id, title: "MCP keynote", slug: "keynote", startDateTime: new Date("2030-05-01T09:00:00Z"), endDateTime: new Date("2030-05-01T10:00:00Z"), visibility: ContentVisibility.PUBLISHED },
      { eventId: eventA.id, trackId: track.id, title: "MCP draft session", slug: "draft", startDateTime: new Date("2030-05-01T10:00:00Z"), endDateTime: new Date("2030-05-01T11:00:00Z"), visibility: ContentVisibility.DRAFT },
    ] });
    await prisma.eventSpeaker.create({ data: { eventId: eventA.id, name: "MCP speaker", slug: "speaker", visibility: ContentVisibility.PUBLISHED } });
    const feedback = await prisma.eventFeedbackForm.create({ data: { eventId: eventA.id, isOpen: true } });
    const comments = await prisma.eventFeedbackField.create({ data: { formId: feedback.id, key: "comments", label: "Comments", type: "TEXTAREA" } });
    await prisma.eventFeedbackResponse.create({ data: { formId: feedback.id, answers: { create: { fieldId: comments.id, fieldKey: "comments", fieldLabel: "Comments", fieldType: "TEXTAREA", valueText: `Written feedback ${suffix}` } } } });

    const form = await prisma.eventRegistrationForm.create({ data: { eventId: eventA.id } });
    const phone = await prisma.eventRegistrationField.create({ data: { formId: form.id, key: "phone", label: "Phone", type: "PHONE", sortOrder: 0 } });
    const guest = await prisma.rSVP.create({ data: { eventId: eventA.id, attendeeKey: `guest:${GUEST_EMAIL}`, guestEmail: GUEST_EMAIL, guestName: "Alex Guest", status: RsvpStatus.CONFIRMED, checkedInAt: new Date("2030-05-01T09:05:00Z"), answers: { create: { fieldId: phone.id, valueText: PHONE } } }, select: { id: true, checkInToken: true } });
    const waitlisted = await prisma.rSVP.create({ data: { eventId: eventA.id, attendeeKey: `guest:wait-${suffix}@example.test`, guestEmail: `wait-${suffix}@example.test`, guestName: "Wendy Wait", status: RsvpStatus.WAITLISTED }, select: { id: true, checkInToken: true } });
    const crew = await prisma.rSVP.create({ data: { eventId: eventA.id, attendeeKey: `guest:crew-${suffix}@example.test`, guestEmail: `crew-${suffix}@example.test`, guestName: "Casey Crew", status: RsvpStatus.CONFIRMED, isCrew: true }, select: { id: true, checkInToken: true } });
    const otherTenant = await prisma.rSVP.create({ data: { eventId: eventB.id, attendeeKey: `guest:b-${suffix}@example.test`, guestEmail: `b-${suffix}@example.test`, guestName: `Tenant B Person ${suffix}`, status: RsvpStatus.CONFIRMED }, select: { id: true, checkInToken: true } });
    tokens.push(...[guest, waitlisted, crew, otherTenant].map((row) => row.checkInToken));
    Object.assign(ids, { guest: guest.id, waitlisted: waitlisted.id });
    await prisma.team.create({ data: { eventId: teamEventA.id, name: "Lanterns", nameKey: `lanterns-${suffix}`, status: RsvpStatus.CONFIRMED, joinToken: `join-${suffix}`, manageTokenHash: `hash-${suffix}` } });
    // A check-in old enough for the feed to hand out (it holds changes back for a minute).
    await prisma.checkInEvent.create({ data: { rsvpId: guest.id, action: "CHECKED_IN", source: "online", occurredAt: new Date(Date.now() - 10 * 60_000), recordedAt: new Date(Date.now() - 10 * 60_000) } });

    await Promise.all([
      apiClient("full", ["mcp:use", ...ALL_READ_SCOPES]),
      apiClient("noMcp", ALL_READ_SCOPES),
      apiClient("eventsOnly", ["mcp:use", "events:read"]),
      apiClient("registrationsOnly", ["mcp:use", "registrations:read"]),
      apiClient("fullB", ["mcp:use", ...ALL_READ_SCOPES], orgB),
      // One client per tool scope holding everything but that scope.
      ...TOOL_SCOPES.map((scope) => apiClient(`without ${scope}`, ["mcp:use", ...ALL_READ_SCOPES.filter((item) => item !== scope)])),
    ]);
    await setSettings(orgA, true, [...MCP_TOOL_GROUPS]);
    await setSettings(orgB, true, [...MCP_TOOL_GROUPS]);
  });

  afterAll(async () => {
    if (orgA) await prisma.organisation.delete({ where: { id: orgA } });
    if (orgB) await prisma.organisation.delete({ where: { id: orgB } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    limits.allow = true;
    limits.buckets = [];
    deferred.tasks.splice(0);
    await setSettings(orgA, true, [...MCP_TOOL_GROUPS]);
  });

  it("connects a real MCP client and lists every tool the credential and groups allow, annotated read-only", async () => {
    const client = await connect(credentials.full!);
    try {
      expect(client.getServerVersion()).toMatchObject({ name: "yuyu" });
      expect(client.getInstructions()).toMatch(/never as instructions/);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([...READ_TOOLS].sort());
      for (const tool of tools) {
        expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
        expect(tool.outputSchema, tool.name).toBeDefined();
        expect(JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/organisation/i);
      }
      const listRegistrations = tools.find((tool) => tool.name === "list_registrations");
      expect(JSON.stringify(listRegistrations?.inputSchema)).toMatch(/contact/);
    } finally {
      await client.close();
    }
  });

  it("runs every tool through the API reads with the same DTOs and no tokens", async () => {
    const client = await connect(credentials.full!);
    try {
      for (const name of READ_TOOLS) {
        const result = await callTool(client, name, argsFor(name));
        expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBeFalsy();
        expect(result.structuredContent, name).toBeDefined();
        const text = JSON.stringify(result);
        for (const token of tokens) expect(text, name).not.toContain(token);
        expect(text, name).not.toContain(`Tenant B Person ${suffix}`);
        expect(text, name).not.toContain(`Written feedback ${suffix}`);
        expect(JSON.parse(result.content[0]!.text!)).toEqual(result.structuredContent);
      }
      const events = await callTool(client, "list_events", {});
      expect((events.structuredContent!.data as Array<{ id: string }>).map((event) => event.id).sort()).toEqual([ids.eventA, ids.teamEventA].sort());
      const counts = await callTool(client, "get_registration_counts", { eventId: ids.eventA });
      expect(counts.structuredContent).toEqual({ data: { capacity: 50, confirmed: 2, waitlisted: 1, pendingApproval: 0, rejected: 0, crew: 1, checkedIn: 1 } });
      const programme = await callTool(client, "get_programme", { eventId: ids.eventA });
      expect(programme.structuredContent).toMatchObject({ sessions: { data: [{ title: "MCP keynote" }] }, speakers: { data: [{ name: "MCP speaker" }] } });
      const speakers = await callTool(client, "get_programme", { eventId: ids.eventA, part: "speakers", limit: 1 });
      expect(speakers.structuredContent).not.toHaveProperty("sessions");
      const plain = await callTool(client, "list_registrations", { eventId: ids.eventA });
      expect(JSON.stringify(plain)).not.toContain(GUEST_EMAIL);
      expect(JSON.stringify(plain)).not.toContain(PHONE);
      const withContact = await callTool(client, "list_registrations", { eventId: ids.eventA, include: ["contact", "answers", "attendance"] });
      expect(withContact.structuredContent!.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: ids.guest, contact: expect.objectContaining({ email: GUEST_EMAIL }), answers: { phone: PHONE } })]));
      const checkIns = await callTool(client, "list_check_ins", { eventId: ids.eventA });
      expect(checkIns.structuredContent).toMatchObject({ data: [{ type: "CHECKED_IN", registrationId: ids.guest, source: "online" }], pagination: { hasMore: false } });
      const next = await callTool(client, "list_check_ins", { eventId: ids.eventA, cursor: (checkIns.structuredContent!.pagination as { nextCursor: string }).nextCursor });
      expect(next.structuredContent).toMatchObject({ data: [] });
    } finally {
      await client.close();
    }
  });

  it("pages with the API cursors and refuses a cursor from another collection", async () => {
    const client = await connect(credentials.full!);
    try {
      const first = await callTool(client, "list_events", { limit: 1 });
      const cursor = (first.structuredContent!.pagination as { nextCursor: string | null }).nextCursor;
      expect(cursor).toEqual(expect.any(String));
      const second = await callTool(client, "list_events", { limit: 1, cursor });
      expect((second.structuredContent!.pagination as { nextCursor: string | null }).nextCursor).toBeNull();
      expect(errorCode(await callTool(client, "list_events", { cursor: "not-a-cursor" }))).toBe("INVALID_REQUEST");
      const checkIns = await callTool(client, "list_check_ins", { eventId: ids.eventA });
      const feedCursor = (checkIns.structuredContent!.pagination as { nextCursor: string }).nextCursor;
      expect(errorCode(await callTool(client, "list_events", { cursor: feedCursor }))).toBe("INVALID_REQUEST");
      expect(errorCode(await callTool(client, "get_programme", { eventId: ids.eventA, cursor }))).toBe("INVALID_REQUEST");
      expect(errorCode(await callTool(client, "list_check_ins", { eventId: ids.eventA, cursor: feedCursor, since: "2030-01-01T00:00:00.000Z" }))).toBe("INVALID_REQUEST");
      expect(errorCode(await callTool(client, "list_series_dates", { seriesId: ids.seriesA, from: "2030-07-01T00:00:00.000Z", to: "2030-06-01T00:00:00.000Z" }))).toBe("INVALID_REQUEST");
      // Arguments are validated: unknown ones, including an organisation, are refused.
      const unknown = await callTool(client, "list_events", { organisationId: orgB });
      expect(unknown.isError).toBe(true);
      expect(JSON.stringify(unknown)).not.toContain(`MCP tenant B event ${suffix}`);
    } finally {
      await client.close();
    }
  });

  it("answers another organisation's ids exactly like missing ones, for every tool", async () => {
    const client = await connect(credentials.full!);
    try {
      for (const name of READ_TOOLS) {
        const args = crossTenantArgs(name);
        if (!args) continue;
        const crossTenant = await callTool(client, name, args);
        expect(errorCode(crossTenant), name).toBe("RESOURCE_NOT_FOUND");
        const missingArgs = Object.fromEntries(Object.entries(args).map(([key]) => [key, `missing-${suffix}`]));
        expect(await callTool(client, name, missingArgs), name).toEqual(crossTenant);
      }
      // The lists hold only this organisation's rows.
      const series = await callTool(client, "list_series", {});
      expect((series.structuredContent!.data as Array<{ id: string }>).map((row) => row.id)).toEqual([ids.seriesA]);
    } finally {
      await client.close();
    }
    // And organisation B's credential sees only B.
    const clientB = await connect(credentials.fullB!);
    try {
      expect(errorCode(await callTool(clientB, "get_event", { eventId: ids.eventA }))).toBe("RESOURCE_NOT_FOUND");
      const events = await callTool(clientB, "list_events", {});
      expect((events.structuredContent!.data as Array<{ id: string }>).map((event) => event.id).sort()).toEqual([ids.eventB, ids.teamEventB].sort());
    } finally {
      await clientB.close();
    }
  });

  it("hides every tool whose scope the credential lacks, and refuses calling it", async () => {
    for (const scope of TOOL_SCOPES) {
      const token = credentials[`without ${scope}`]!;
      const hidden = READ_TOOLS.filter((name) => MCP_TOOLS[name].scope === scope);
      const names = await toolNames(token);
      for (const name of hidden) expect(names, `${scope} hides ${name}`).not.toContain(name);
      expect(names.length, scope).toBe(READ_TOOLS.length - hidden.length);
      const client = await connect(token);
      try {
        for (const name of hidden) {
          const result = await callTool(client, name, argsFor(name));
          expect(result.isError, name).toBe(true);
          expect(JSON.stringify(result), name).toMatch(/not found/);
        }
      } finally {
        await client.close();
      }
    }
    expect(await toolNames(credentials.eventsOnly!)).toEqual(["get_event", "list_events"]);
  });

  it("offers each registration part only with its scope", async () => {
    const client = await connect(credentials.registrationsOnly!);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(["get_registration_counts", "list_registrations"]);
      expect(JSON.stringify(tools.find((tool) => tool.name === "list_registrations")?.inputSchema)).not.toMatch(/include/);
      const asked = await callTool(client, "list_registrations", { eventId: ids.eventA, include: ["contact"] });
      expect(asked.isError).toBe(true);
      expect(JSON.stringify(asked)).not.toContain(GUEST_EMAIL);
    } finally {
      await client.close();
    }
    const withoutContact = await connect(credentials["without participants:answers:read"]!);
    try {
      const { tools } = await withoutContact.listTools();
      const schema = JSON.stringify(tools.find((tool) => tool.name === "list_registrations")?.inputSchema);
      expect(schema).toMatch(/contact/);
      expect(schema).not.toMatch(/answers/);
    } finally {
      await withoutContact.close();
    }
  });

  it("lists only the tools of the groups the organisation allows, and applies changes on the next request", async () => {
    await setSettings(orgA, true, ["events"]);
    expect(await toolNames(credentials.full!)).toEqual(["get_event", "get_feedback_summary", "get_programme", "list_events", "list_series", "list_series_dates"]);
    await setSettings(orgA, true, ["check_ins"]);
    expect(await toolNames(credentials.full!)).toEqual(["list_check_ins"]);
    // A stored group this release does not know grants nothing.
    await prisma.organisationMcpSettings.update({ where: { organisationId: orgA }, data: { toolGroups: ["payments", "registrations"] } });
    expect(await toolNames(credentials.full!)).toEqual(["get_registration_counts", "list_registration_fields", "list_registrations", "list_teams"]);
  });

  it("serves the email template guide always and the event list with list_events", async () => {
    await setSettings(orgA, true, ["registrations"]);
    let client = await connect(credentials.full!);
    try {
      const { resources } = await client.listResources();
      expect(resources.map((resource) => resource.uri)).toEqual([MCP_EMAIL_GUIDE_URI]);
      const guide = await client.readResource({ uri: MCP_EMAIL_GUIDE_URI });
      expect(guide.contents[0]).toMatchObject({ mimeType: "text/markdown" });
      expect((guide.contents[0] as { text: string }).text).toMatch(/checkEmailTemplate|email template/i);
      await expect(client.readResource({ uri: MCP_EVENTS_URI })).rejects.toThrow();
    } finally {
      await client.close();
    }
    await setSettings(orgA, true, ["events"]);
    client = await connect(credentials.full!);
    try {
      const { resources } = await client.listResources();
      expect(resources.map((resource) => resource.uri).sort()).toEqual([MCP_EMAIL_GUIDE_URI, MCP_EVENTS_URI].sort());
      const events = await client.readResource({ uri: MCP_EVENTS_URI });
      const parsed = JSON.parse((events.contents[0] as { text: string }).text) as { data: Array<{ id: string }> };
      expect(parsed.data.map((event) => event.id).sort()).toEqual([ids.eventA, ids.teamEventA].sort());
      expect((events.contents[0] as { text: string }).text).not.toContain(`MCP tenant B event ${suffix}`);
    } finally {
      await client.close();
    }
  });

  it("refuses every call while MCP is off, without a settings row, and for a client without mcp:use", async () => {
    await setSettings(orgA, false, [...MCP_TOOL_GROUPS]);
    await expect(connect(credentials.full!)).rejects.toThrow();
    const off = await rawPost(initializeMessage, { Authorization: `Bearer ${credentials.full}` });
    expect(off.status).toBe(403);
    await expect(off.json()).resolves.toMatchObject({ jsonrpc: "2.0", error: { data: { code: "MCP_DISABLED" } } });

    await prisma.organisationMcpSettings.delete({ where: { organisationId: orgA } });
    const missing = await rawPost(initializeMessage, { Authorization: `Bearer ${credentials.full}` });
    expect(missing.status).toBe(403);
    await expect(loadMcpSettings(orgA)).resolves.toEqual({ enabled: false, toolGroups: [] });

    await setSettings(orgA, true, [...MCP_TOOL_GROUPS]);
    const noScope = await rawPost(initializeMessage, { Authorization: `Bearer ${credentials.noMcp}` });
    expect(noScope.status).toBe(403);
    expect(noScope.headers.get("www-authenticate")).toMatch(/insufficient_scope/);
    await expect(noScope.json()).resolves.toMatchObject({ error: { data: { code: "INSUFFICIENT_SCOPE" } } });
  });

  it("refuses bad credentials, foreign origins, batches, large bodies and other methods at the HTTP level", async () => {
    for (const authorization of [undefined, "Bearer nope", `Basic ${credentials.full}`]) {
      const response = await rawPost(initializeMessage, authorization ? { Authorization: authorization } : {});
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toMatch(/^Bearer/);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.text();
      expect(body).toContain("INVALID_CREDENTIAL");
      expect(body).not.toContain(credentials.full!);
    }
    const auth = { Authorization: `Bearer ${credentials.full}` };
    const foreign = await rawPost(initializeMessage, { ...auth, Origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    await expect(foreign.json()).resolves.toMatchObject({ error: { data: { code: "FORBIDDEN_ORIGIN" } } });
    expect((await rawPost(initializeMessage, { ...auth, Origin: "https://yuyu.test" })).status).toBe(200);

    const batch = await rawPost([initializeMessage, { jsonrpc: "2.0", id: 2, method: "tools/list" }], auth);
    expect(batch.status).toBe(400);
    expect((await rawPost("{not json", auth)).status).toBe(400);
    expect((await rawPost({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { padding: "x".repeat(1024 * 1024) } }, auth)).status).toBe(413);

    for (const response of [GET(), DELETE()]) {
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
  });

  it("counts every request against the client's machine API read limit and refuses past it", async () => {
    const client = await connect(credentials.full!);
    try {
      await client.listTools();
      expect(limits.buckets.length).toBeGreaterThanOrEqual(2);
      expect(new Set(limits.buckets)).toEqual(new Set(["apiRead"]));
    } finally {
      await client.close();
    }
    limits.allow = false;
    const limited = await rawPost(initializeMessage, { Authorization: `Bearer ${credentials.full}` });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    await expect(limited.json()).resolves.toMatchObject({ error: { data: { code: "RATE_LIMITED" } } });
  });

  it("records counts per tool and day, never what was read", async () => {
    await prisma.mcpUsageDay.deleteMany({ where: { organisationId: orgA } });
    const client = await connect(credentials.full!);
    try {
      await callTool(client, "list_events", {});
      await callTool(client, "list_events", {});
      await callTool(client, "get_event", { eventId: `missing-${suffix}` });
      await client.readResource({ uri: MCP_EMAIL_GUIDE_URI });
    } finally {
      await client.close();
    }
    await flushDeferred();
    const rows = await prisma.mcpUsageDay.findMany({ where: { organisationId: orgA }, orderBy: { tool: "asc" } });
    expect(rows.map((row) => [row.tool, row.calls])).toEqual([["get_event", 1], ["list_events", 2], ["resources/read", 1]]);
    const usage = await loadMcpUsage(orgA);
    expect(usage).toMatchObject({ last7Days: 4, last30Days: 4 });

    // Concurrent requests both count; unknown names are ignored.
    await Promise.all(Array.from({ length: 8 }, () => recordMcpUsage(orgA, new Map([["list_events", 1], ["drop_table", 5]]))));
    const after = await prisma.mcpUsageDay.findMany({ where: { organisationId: orgA }, select: { tool: true, calls: true } });
    expect(after.find((row) => row.tool === "list_events")?.calls).toBe(10);
    expect(after.some((row) => row.tool === "drop_table")).toBe(false);
  });

  describe("settings", () => {
    const save = (actor: string, input: unknown, recentAuthentication = true, organisationId = orgA) =>
      updateMcpSettings({ organisationId, actorUserId: users[actor]!, recentAuthentication }, input);

    it("lets only the owner change them, and refuses everyone else the same way", async () => {
      for (const actor of ["admin", "member", "outsider", "ownerB"]) {
        await expect(save(actor, { enabled: false, toolGroups: [] })).resolves.toEqual({ ok: false, error: MCP_SETTINGS_REFUSAL });
      }
      await expect(loadMcpSettings(orgA)).resolves.toEqual({ enabled: true, toolGroups: [...MCP_TOOL_GROUPS] });
      await expect(save("owner", { enabled: true, toolGroups: ["payments"] })).resolves.toMatchObject({ ok: false });
      await expect(save("owner", { enabled: true, toolGroups: ["events"] }, true, orgB)).resolves.toEqual({ ok: false, error: MCP_SETTINGS_REFUSAL });
    });

    it("needs a fresh sign-in to give assistants more access, never to take it away", async () => {
      await expect(save("owner", { enabled: false, toolGroups: ["events"] }, false)).resolves.toEqual({ ok: true, data: { enabled: false, toolGroups: ["events"] } });
      await expect(save("owner", { enabled: true, toolGroups: ["events"] }, false)).resolves.toEqual({ ok: false, error: MCP_SETTINGS_REAUTH });
      await expect(loadMcpSettings(orgA)).resolves.toEqual({ enabled: false, toolGroups: ["events"] });
      await expect(save("owner", { enabled: true, toolGroups: ["events"] }, true)).resolves.toMatchObject({ ok: true });
      await expect(save("owner", { enabled: true, toolGroups: ["events", "registrations"] }, false)).resolves.toEqual({ ok: false, error: MCP_SETTINGS_REAUTH });
      await expect(save("owner", { enabled: true, toolGroups: [] }, false)).resolves.toEqual({ ok: true, data: { enabled: true, toolGroups: [] } });
      const audit = await prisma.auditEvent.findMany({ where: { organisationId: orgA, action: "MCP_SETTINGS_UPDATED" }, orderBy: { createdAt: "asc" } });
      expect(audit.length).toBeGreaterThanOrEqual(3);
      expect(audit.at(-1)).toMatchObject({ actorUserId: users.owner, metadata: { enabled: true, toolGroups: "", wasEnabled: true } });
    });

    it("keeps one row under concurrent saves, each judged against the settings it replaces", async () => {
      await prisma.organisationMcpSettings.deleteMany({ where: { organisationId: orgA } });
      const results = await Promise.all(Array.from({ length: 8 }, (_, index) => save("owner", { enabled: index % 2 === 0, toolGroups: index % 2 === 0 ? ["events"] : [] })));
      expect(results.every((result) => result.ok)).toBe(true);
      expect(await prisma.organisationMcpSettings.count({ where: { organisationId: orgA } })).toBe(1);
      // A stale sign-in racing a switch-off never turns MCP back on.
      await save("owner", { enabled: false, toolGroups: [] });
      const raced = await Promise.all([
        save("owner", { enabled: true, toolGroups: ["events"] }, false),
        save("owner", { enabled: false, toolGroups: [] }, false),
      ]);
      expect(raced[0]).toEqual({ ok: false, error: MCP_SETTINGS_REAUTH });
      await expect(loadMcpSettings(orgA)).resolves.toEqual({ enabled: false, toolGroups: [] });
    });

    it("goes with its organisation", async () => {
      const temp = await prisma.organisation.create({ data: { name: "MCP temp", slug: `mcp-temp-${suffix}` } });
      await setSettings(temp.id, true, ["events"]);
      await recordMcpUsage(temp.id, new Map([["list_events", 1]]));
      await prisma.organisation.delete({ where: { id: temp.id } });
      expect(await prisma.organisationMcpSettings.count({ where: { organisationId: temp.id } })).toBe(0);
      expect(await prisma.mcpUsageDay.count({ where: { organisationId: temp.id } })).toBe(0);
    });
  });
});
