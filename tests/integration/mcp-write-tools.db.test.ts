import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Never let an ambient Redis leak into this suite; the limiters are switched per bucket below.
process.env.REDIS_URL = "";
const deferred = vi.hoisted(() => ({ tasks: [] as Array<() => unknown> }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    deferred.tasks.push(task);
  },
}));
const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const webhooks = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock("@/lib/webhooks/emit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/webhooks/emit")>()), emitWebhookEvent: webhooks.emit }));
const limits = vi.hoisted(() => ({ blocked: new Set<string>(), buckets: [] as string[] }));
vi.mock("@/lib/rateLimit", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/rateLimit")>();
  return {
    ...original,
    checkRateLimitById: async (bucket: string) => {
      limits.buckets.push(bucket);
      return !limits.blocked.has(bucket);
    },
    recordRateLimitHit: async () => ({ count: 1, max: 200 }),
    releaseRateLimitHit: async () => undefined,
    rateLimitResetSeconds: async () => 30,
  };
});
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));

import { prisma } from "@/lib/db";
import { generateApiCredential } from "@/lib/api/v1/credentials";
import { idempotencyKeyDigest } from "@/lib/api/v1/idempotencyKey";
import { POST } from "@/app/api/mcp/route";
import { POST as registerRoute } from "@/app/api/v1/events/[eventId]/registrations/route";
import { saveEmailTemplate, discardEmailTemplateDraft } from "@/app/actions/email-templates";
import { saveEmailTemplateDraftForActor, EMAIL_TEMPLATE_DRAFT_REFUSAL } from "@/lib/core/emailTemplateDrafts";
import { userActor } from "@/lib/core/actor";
import { organisationEmail } from "@/lib/emailTemplates/store";
import { EMAIL_TEMPLATE_IDS } from "@/lib/emailTemplates/catalog";
import { standardContentPreset, standardLayoutPreset } from "@/lib/emailTemplates/presets";
import { MCP_TOOLS, MCP_TOOL_GROUPS, MCP_TOOL_NAMES, isMcpWriteTool, type McpToolName } from "@/lib/mcp/tools";
import { MCP_REPLAYED_META } from "@/lib/mcp/writeTools";

/*
 * MCP tools that change data and the email template tools (roadmap 8.2
 * part B, docs/MCP.md), driven by the official MCP client over Streamable
 * HTTP with the route handler as its fetch. Covers: the write tools run the
 * machine API writes for the credential's client (capacity, waitlist,
 * approval, duplicates, PASS_REQUIRED on grouped events, drafts, audit as
 * the client); idempotency keys (replays, reuse, concurrency, one key across
 * MCP and /api/v1); the apiWrite limit; annotations; wrong-scope and
 * cross-tenant answers for every tool; no ticket links, names or emails in
 * any answer; validate never saves; drafts never change sent email, and the
 * editor's review, save and discard.
 */

const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
const ENDPOINT = "https://yuyu.test/api/mcp";
const ids: Record<string, string> = {};
const users: Record<string, string> = {};
const credentials: Record<string, string> = {};
const emails: string[] = [];
let orgA = "";
let orgB = "";
let slugA = "";

const WRITE_SCOPES = ["registrations:write", "registrations:manage", "checkins:write", "events:write", "events:publish", "email_templates:write"];
const ALL_SCOPES = ["mcp:use", "events:read", "registrations:read", "email_templates:read", ...WRITE_SCOPES];
const PART_B_TOOLS = MCP_TOOL_NAMES.filter((name) => isMcpWriteTool(name) || MCP_TOOLS[name].group === "email_templates");
const PART_B_SCOPES = [...new Set(PART_B_TOOLS.map((name) => MCP_TOOLS[name].scope))];

async function apiClient(name: string, scopes: string[], organisationId = orgA) {
  const created = await prisma.apiClient.create({ data: { organisationId, name, scopes: { create: scopes.map((scope) => ({ scope })) } } });
  const id = `cr${randomUUID().replace(/-/g, "").slice(0, 30)}`;
  const credential = generateApiCredential(id);
  await prisma.apiCredential.create({ data: { id, apiClientId: created.id, name: "Primary", secretHash: credential.secretHash } });
  credentials[name] = credential.token;
  return created.id;
}

async function setSettings(organisationId: string, toolGroups: readonly string[]) {
  await prisma.organisationMcpSettings.upsert({ where: { organisationId }, create: { organisationId, enabled: true, toolGroups: [...toolGroups] }, update: { enabled: true, toolGroups: [...toolGroups] } });
}

function routeFetch() {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    return POST(new Request(request.url, { method: request.method, headers: request.headers, body: request.method === "POST" ? await request.text() : undefined }));
  };
}

async function connect(token: string) {
  const client = new Client({ name: "yuyu-write-tools-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), { fetch: routeFetch(), requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read DTO fields the schemas already checked
type Dto = Record<string, any>;
type ToolResult = { isError?: boolean; structuredContent?: Dto; content: Array<{ type: string; text?: string }>; _meta?: Record<string, unknown> };

/** One connected client per credential for the whole suite. */
const clients = new Map<string, Client>();
async function client(name = "writer") {
  let connected = clients.get(name);
  if (!connected) {
    connected = await connect(credentials[name]!);
    clients.set(name, connected);
  }
  return connected;
}

async function call(name: McpToolName, args: Record<string, unknown>, as = "writer") {
  return (await (await client(as)).callTool({ name, arguments: args })) as ToolResult;
}

function errorOf(result: ToolResult) {
  expect(result.isError, JSON.stringify(result.content)).toBe(true);
  const text = result.content.find((part) => part.type === "text")?.text ?? "";
  try {
    return (JSON.parse(text) as { error: { code: string; message: string; fieldErrors?: Record<string, string[]> } }).error;
  } catch {
    return { code: text, message: text };
  }
}

function dataOf(result: ToolResult) {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent!.data as Dto;
}

function email(label: string) {
  const value = `${label}-${randomUUID().slice(0, 6)}-${suffix}@example.test`;
  emails.push(value);
  return value;
}

const key = () => randomUUID();

async function makeEvent(organisationId: string, overrides: Partial<{ capacity: number | null; privacyType: EventPrivacyType; status: EventStatus; eventGroupId: string }> = {}) {
  const status = overrides.status ?? EventStatus.PUBLISHED;
  return prisma.event.create({ data: {
    organisationId,
    title: `MCP writes ${suffix}`,
    slug: `mcp-writes-${randomUUID().slice(0, 8)}`,
    startDateTime: new Date("2035-01-01T10:00:00.000Z"),
    endDateTime: new Date("2035-01-01T12:00:00.000Z"),
    timezone: "UTC",
    location: "Main hall",
    status,
    privacyType: overrides.privacyType ?? EventPrivacyType.PUBLIC,
    capacity: overrides.capacity ?? null,
    ...(overrides.eventGroupId ? { eventGroupId: overrides.eventGroupId, groupRole: "ACTIVITY" as const } : {}),
    page: { create: { isPublished: status === EventStatus.PUBLISHED } },
  } });
}

async function guest(eventId: string, status: RsvpStatus = RsvpStatus.CONFIRMED) {
  const address = email("guest");
  return prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${address}`, guestEmail: address, guestName: "Gita Guest", status }, select: { id: true, checkInToken: true, guestEmail: true } });
}

/** No ticket or check-in code, token, name or email anywhere in an answer. */
function expectNoSecretsOrPeople(result: ToolResult, person?: { email?: string | null; name?: string; token?: string }) {
  const text = JSON.stringify(result);
  expect(text).not.toMatch(/token|ticket|scanCode/i);
  // "qr" is looked for in field names only: generated ids in an answer contain it by chance.
  expect(text).not.toMatch(/[a-z_]*qr[a-z_]*\\?":/i);
  if (person?.email) expect(text).not.toContain(person.email);
  if (person?.name) expect(text).not.toContain(person.name);
  if (person?.token) expect(text).not.toContain(person.token);
}

const LAYOUT_HTML = '<html><body><table width="600"><tr><td>{{content}}</td></tr><tr><td><a href="{{unsubscribeUrl}}">Unsubscribe</a></td></tr></table></body></html>';
const CONFIRMED_HTML = '<h2>See you at {{event}}</h2><p>{{greeting}}</p><p><a href="{{ticketUrl}}">Your ticket</a></p>';

describe.sequential("MCP tools that change data", () => {
  beforeAll(async () => {
    const [a, b] = await Promise.all([
      prisma.organisation.create({ data: { name: "MCP writes A", slug: `mcp-writes-a-${suffix}` } }),
      prisma.organisation.create({ data: { name: "MCP writes B", slug: `mcp-writes-b-${suffix}` } }),
    ]);
    orgA = a.id;
    orgB = b.id;
    slugA = a.slug;
    for (const [name, role, organisationId] of [
      ["owner", MembershipRole.OWNER, orgA],
      ["admin", MembershipRole.ADMIN, orgA],
      ["member", MembershipRole.MEMBER, orgA],
      ["adminB", MembershipRole.ADMIN, orgB],
    ] as const) {
      const user = await prisma.user.create({ data: { email: `mcp-writes-${name}-${suffix}@example.test`, name: `MCP ${name}` } });
      users[name] = user.id;
      await prisma.membership.create({ data: { userId: user.id, organisationId, role } });
    }
    ids.writer = await apiClient("writer", ALL_SCOPES);
    ids.writerB = await apiClient("writerB", ALL_SCOPES, orgB);
    ids.reader = await apiClient("reader", ["mcp:use", "events:read", "registrations:read", "email_templates:read"]);
    for (const scope of PART_B_SCOPES) await apiClient(`without ${scope}`, ALL_SCOPES.filter((item) => item !== scope));
    await setSettings(orgA, MCP_TOOL_GROUPS);
    await setSettings(orgB, MCP_TOOL_GROUPS);
  });

  afterAll(async () => {
    for (const connected of clients.values()) await connected.close().catch(() => undefined);
    const orgIds = [orgA, orgB].filter(Boolean);
    const events = await prisma.event.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    for (const to of emails) await prisma.outboxMessage.deleteMany({ where: { payload: { path: ["to"], equals: to } } });
    await prisma.checkInEvent.deleteMany({ where: { rsvp: { eventId: { in: events.map((event) => event.id) } } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    limits.blocked.clear();
    limits.buckets = [];
    webhooks.emit.mockClear();
    deferred.tasks.splice(0);
    identity.id = "";
    await setSettings(orgA, MCP_TOOL_GROUPS);
  });

  describe("catalogue", () => {
    it("lists every part B tool with annotations, an idempotency key on each write and no organisation argument", async () => {
      const { tools } = await (await client()).listTools();
      const listed = new Map(tools.map((tool) => [tool.name, tool]));
      for (const name of PART_B_TOOLS) {
        const tool = listed.get(name);
        expect(tool, name).toBeDefined();
        expect(JSON.stringify(tool!.inputSchema), name).not.toMatch(/organisation/i);
        expect(tool!.outputSchema, name).toBeDefined();
        if (isMcpWriteTool(name)) {
          expect(tool!.annotations, name).toMatchObject({ readOnlyHint: false, idempotentHint: true, destructiveHint: MCP_TOOLS[name].destructive === true });
          expect((tool!.inputSchema as { required?: string[] }).required, name).toContain("idempotencyKey");
        } else {
          expect(tool!.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
        }
      }
      expect(listed.get("create_registration")!.annotations).toMatchObject({ destructiveHint: false, openWorldHint: true });
      expect(listed.get("cancel_registration")!.annotations).toMatchObject({ destructiveHint: true, openWorldHint: false });
      expect(listed.get("save_email_template_draft")!.annotations).toMatchObject({ destructiveHint: true });
    });

    it("offers no tool that changes data unless the owner allowed its group", async () => {
      await setSettings(orgA, ["events", "registrations", "check_ins"]);
      const fresh = await connect(credentials.writer!);
      try {
        const { tools } = await fresh.listTools();
        expect(tools.map((tool) => tool.name).filter((name) => PART_B_TOOLS.includes(name as McpToolName))).toEqual([]);
        const event = await makeEvent(orgA);
        const refused = (await fresh.callTool({ name: "create_registration", arguments: { eventId: event.id, email: email("off"), name: "Off Group", idempotencyKey: key() } })) as ToolResult;
        expect(refused.isError).toBe(true);
        expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
      } finally {
        await fresh.close();
      }
      await setSettings(orgA, ["email_templates"]);
      const templatesOnly = await connect(credentials.writer!);
      try {
        const { tools } = await templatesOnly.listTools();
        // Reading and checking without saving drafts.
        expect(tools.map((tool) => tool.name).sort()).toEqual(["get_email_template", "list_email_template_kinds", "validate_email_template"]);
        const refused = (await templatesOnly.callTool({ name: "save_email_template_draft", arguments: { kind: "registration-confirmed", html: CONFIRMED_HTML, idempotencyKey: key() } })) as ToolResult;
        expect(refused.isError).toBe(true);
      } finally {
        await templatesOnly.close();
      }
      await setSettings(orgA, ["email_template_changes"]);
      const draftsOnly = await connect(credentials.writer!);
      try {
        const { tools } = await draftsOnly.listTools();
        expect(tools.map((tool) => tool.name)).toEqual(["save_email_template_draft"]);
      } finally {
        await draftsOnly.close();
      }
    });

    it("hides every part B tool whose scope the credential lacks, and refuses calling it", async () => {
      for (const scope of PART_B_SCOPES) {
        const hidden = PART_B_TOOLS.filter((name) => MCP_TOOLS[name].scope === scope);
        const { tools } = await (await client(`without ${scope}`)).listTools();
        const names = tools.map((tool) => tool.name);
        for (const name of hidden) expect(names, `${scope} hides ${name}`).not.toContain(name);
        for (const name of hidden) {
          const result = await call(name, { idempotencyKey: key() }, `without ${scope}`);
          expect(result.isError, name).toBe(true);
          expect(JSON.stringify(result), name).toMatch(/not found/);
        }
      }
      // A client with only read scopes sees the email template reads, and no writes.
      const { tools } = await (await client("reader")).listTools();
      expect(tools.map((tool) => tool.name).filter((name) => PART_B_TOOLS.includes(name as McpToolName)).sort()).toEqual(["get_email_template", "list_email_template_kinds", "validate_email_template"]);
    });
  });

  describe("registrations", () => {
    it("registers through the core with capacity, waitlist, approval and duplicate rules, audited as the client", async () => {
      const full = await makeEvent(orgA, { capacity: 1 });
      const person = { email: email("asha"), name: "Asha Example" };
      const first = await call("create_registration", { eventId: full.id, ...person, idempotencyKey: key() });
      expect(dataOf(first)).toMatchObject({ status: RsvpStatus.CONFIRMED, notified: false });
      expect(Object.keys(dataOf(first)).sort()).toEqual(["id", "notified", "status"]);
      expectNoSecretsOrPeople(first, person);
      const second = await call("create_registration", { eventId: full.id, email: email("second"), name: "Second Guest", idempotencyKey: key() });
      expect(dataOf(second).status).toBe(RsvpStatus.WAITLISTED);
      expect(errorOf(await call("create_registration", { eventId: full.id, ...person, idempotencyKey: key() })).code).toBe("ALREADY_REGISTERED");

      const approval = await makeEvent(orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED });
      expect(dataOf(await call("create_registration", { eventId: approval.id, email: email("pending"), name: "Pending Guest", idempotencyKey: key() })).status).toBe(RsvpStatus.PENDING_APPROVAL);

      const rsvpId = dataOf(first).id as string;
      expect(await prisma.auditEvent.findFirst({ where: { action: "MANUAL_RSVP_CREATED", targetId: rsvpId } })).toMatchObject({ actorUserId: null, actorApiClientId: ids.writer, organisationId: orgA });
      expect(webhooks.emit.mock.calls.map(([payload]) => (payload as { type: string }).type)).toContain("registration.created");
      expect(await prisma.outboxMessage.count({ where: { payload: { path: ["to"], equals: person.email } } })).toBe(0);
    });

    it("emails the guest only with notify", async () => {
      const event = await makeEvent(orgA);
      const person = { email: email("notify"), name: "Noor Notify" };
      expect(dataOf(await call("create_registration", { eventId: event.id, ...person, notify: true, idempotencyKey: key() }))).toMatchObject({ notified: true });
      expect(await prisma.outboxMessage.count({ where: { payload: { path: ["to"], equals: person.email } } })).toBe(1);
    });

    it("approves, declines, promotes and cancels with the core's rules", async () => {
      const approval = await makeEvent(orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED, capacity: 1 });
      const asha = await guest(approval.id, RsvpStatus.PENDING_APPROVAL);
      const ben = await guest(approval.id, RsvpStatus.PENDING_APPROVAL);
      const approved = await call("approve_registration", { eventId: approval.id, registrationId: asha.id, idempotencyKey: key() });
      expect(dataOf(approved)).toEqual({ id: asha.id, status: RsvpStatus.CONFIRMED, notified: false });
      expectNoSecretsOrPeople(approved, { email: asha.guestEmail, token: asha.checkInToken });
      // The one place is taken: approving another is refused, and nothing changes.
      expect(errorOf(await call("approve_registration", { eventId: approval.id, registrationId: ben.id, idempotencyKey: key() })).code).toBe("CONFLICT");
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: ben.id } })).status).toBe(RsvpStatus.PENDING_APPROVAL);
      expect(dataOf(await call("reject_registration", { eventId: approval.id, registrationId: ben.id, idempotencyKey: key() }))).toMatchObject({ status: RsvpStatus.REJECTED });

      const capped = await makeEvent(orgA, { capacity: 1 });
      const seat = await guest(capped.id);
      const waiting = await guest(capped.id, RsvpStatus.WAITLISTED);
      expect(errorOf(await call("promote_from_waitlist", { eventId: capped.id, registrationId: waiting.id, idempotencyKey: key() })).code).toBe("CONFLICT");
      expect(dataOf(await call("cancel_registration", { eventId: capped.id, registrationId: seat.id, idempotencyKey: key() }))).toEqual({ id: seat.id, cancelled: true, childrenCancelled: 0 });
      expect(await prisma.auditEvent.findFirst({ where: { action: "RSVP_CANCELLED", targetId: seat.id } })).toMatchObject({ actorApiClientId: ids.writer, actorUserId: null });
      const after = await prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } });
      if (after.status === RsvpStatus.WAITLISTED) {
        expect(dataOf(await call("promote_from_waitlist", { eventId: capped.id, registrationId: waiting.id, idempotencyKey: key() })).status).toBe(RsvpStatus.CONFIRMED);
      } else {
        expect(after.status).toBe(RsvpStatus.CONFIRMED);
      }
    });

    it("refuses every registration change on an event in an event group with PASS_REQUIRED", async () => {
      const group = await prisma.eventGroup.create({ data: {
        organisationId: orgA, title: "Open Day", slug: `open-day-${suffix}`, timezone: "UTC",
        startDateTime: new Date("2035-01-01T09:00:00.000Z"), endDateTime: new Date("2035-01-01T18:00:00.000Z"),
      } });
      const grouped = await makeEvent(orgA, { eventGroupId: group.id });
      expect(errorOf(await call("create_registration", { eventId: grouped.id, email: email("grouped"), name: "Grouped Guest", idempotencyKey: key() })).code).toBe("PASS_REQUIRED");
      const existing = await guest(grouped.id, RsvpStatus.PENDING_APPROVAL);
      for (const name of ["approve_registration", "reject_registration", "promote_from_waitlist", "cancel_registration"] as const) {
        expect(errorOf(await call(name, { eventId: grouped.id, registrationId: existing.id, idempotencyKey: key() })).code, name).toBe("PASS_REQUIRED");
      }
      expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: existing.id } })).toMatchObject({ status: RsvpStatus.PENDING_APPROVAL });
      expect(await prisma.rSVP.count({ where: { eventId: grouped.id } })).toBe(1);
    });
  });

  describe("check-in", () => {
    it("checks in and undoes as the client, needs force for a registration that is not confirmed, and never returns the ticket", async () => {
      const event = await makeEvent(orgA);
      const confirmed = await guest(event.id);
      const waiting = await guest(event.id, RsvpStatus.WAITLISTED);
      const checkedIn = await call("check_in", { eventId: event.id, registrationId: confirmed.id, idempotencyKey: key() });
      expect(dataOf(checkedIn)).toMatchObject({ registrationId: confirmed.id, alreadyCheckedIn: false, day: null });
      expectNoSecretsOrPeople(checkedIn, { email: confirmed.guestEmail, name: "Gita Guest", token: confirmed.checkInToken });
      expect(await prisma.checkInEvent.findFirst({ where: { rsvpId: confirmed.id, action: "CHECKED_IN" } })).toMatchObject({ source: "api", actorApiClientId: ids.writer, actorUserId: null });
      expect(errorOf(await call("check_in", { eventId: event.id, registrationId: waiting.id, idempotencyKey: key() })).code).toBe("NEEDS_FORCE");
      expect(dataOf(await call("check_in", { eventId: event.id, registrationId: waiting.id, force: true, idempotencyKey: key() })).alreadyCheckedIn).toBe(false);
      expect(dataOf(await call("undo_check_in", { eventId: event.id, registrationId: confirmed.id, idempotencyKey: key() }))).toMatchObject({ registrationId: confirmed.id, undone: true });
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: confirmed.id } })).checkedInAt).toBeNull();
      expect(errorOf(await call("undo_check_in", { eventId: event.id, registrationId: confirmed.id, idempotencyKey: key() })).code).toBe("CONFLICT");
    });
  });

  describe("events", () => {
    it("creates a draft, edits only what is sent, publishes the event and its page together and then refuses edits", async () => {
      const created = await call("create_draft_event", {
        title: "Repair café", description: "Bring something broken.", startDateTime: "2035-05-04T10:00", endDateTime: "2035-05-04T13:00",
        timezone: "Europe/Berlin", location: "Community hall", capacity: 40, idempotencyKey: key(),
      });
      const event = dataOf(created);
      expect(event).toMatchObject({ title: "Repair café", status: "DRAFT", capacity: 40, startDateTime: "2035-05-04T08:00:00.000Z" });
      expect(await prisma.eventPage.findUniqueOrThrow({ where: { eventId: event.id } })).toMatchObject({ isPublished: false });
      expect(await prisma.auditEvent.findFirst({ where: { action: "EVENT_CREATED", targetId: event.id } })).toMatchObject({ actorApiClientId: ids.writer });

      expect(dataOf(await call("update_draft_event", { eventId: event.id, capacity: null, idempotencyKey: key() }))).toMatchObject({ capacity: null, title: "Repair café", status: "DRAFT" });
      expect(errorOf(await call("update_draft_event", { eventId: event.id, idempotencyKey: key() })).code).toBe("INVALID_REQUEST");
      // A status is not an argument: drafts only.
      expect((await call("create_draft_event", { title: "Live", description: "D", startDateTime: "2035-05-04T10:00", endDateTime: "2035-05-04T11:00", timezone: "UTC", status: "PUBLISHED", idempotencyKey: key() })).isError).toBe(true);

      expect(dataOf(await call("publish_event", { eventId: event.id, idempotencyKey: key() }))).toMatchObject({ id: event.id, status: "PUBLISHED" });
      expect(await prisma.eventPage.findUniqueOrThrow({ where: { eventId: event.id } })).toMatchObject({ isPublished: true });
      expect(await prisma.auditEvent.findFirst({ where: { action: "EVENT_PUBLISHED", targetId: event.id } })).toMatchObject({ actorApiClientId: ids.writer });
      expect(errorOf(await call("update_draft_event", { eventId: event.id, title: "Changed after publishing", idempotencyKey: key() })).code).toBe("DRAFT_ONLY");
    });
  });

  describe("tenancy", () => {
    it("answers another organisation's ids exactly like missing ones for every tool that takes one, and changes nothing there", async () => {
      const eventB = await makeEvent(orgB, { status: EventStatus.DRAFT });
      const rsvpB = await guest(eventB.id, RsvpStatus.PENDING_APPROVAL);
      const eventA = await makeEvent(orgA);
      const crossTenant: Array<[McpToolName, Record<string, unknown>]> = [
        ["create_registration", { eventId: eventB.id, email: email("cross"), name: "Cross Guest" }],
        ["approve_registration", { eventId: eventB.id, registrationId: rsvpB.id }],
        ["reject_registration", { eventId: eventB.id, registrationId: rsvpB.id }],
        ["promote_from_waitlist", { eventId: eventB.id, registrationId: rsvpB.id }],
        ["cancel_registration", { eventId: eventB.id, registrationId: rsvpB.id }],
        ["check_in", { eventId: eventB.id, registrationId: rsvpB.id, force: true }],
        ["undo_check_in", { eventId: eventB.id, registrationId: rsvpB.id }],
        ["update_draft_event", { eventId: eventB.id, title: "Taken over" }],
        ["publish_event", { eventId: eventB.id }],
        // Its own event with another organisation's registration.
        ["approve_registration", { eventId: eventA.id, registrationId: rsvpB.id }],
        ["check_in", { eventId: eventA.id, registrationId: rsvpB.id, force: true }],
      ];
      for (const [name, args] of crossTenant) {
        const refused = errorOf(await call(name, { ...args, idempotencyKey: key() }));
        expect(refused, name).toEqual({ code: "RESOURCE_NOT_FOUND", message: "The requested resource was not found." });
        const missing = Object.fromEntries(Object.entries(args).map(([field, value]) => [field, field.endsWith("Id") ? `missing-${suffix}` : value]));
        expect(errorOf(await call(name, { ...missing, idempotencyKey: key() })), name).toEqual(refused);
      }
      expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvpB.id } })).toMatchObject({ status: RsvpStatus.PENDING_APPROVAL, checkedInAt: null });
      expect(await prisma.event.findUniqueOrThrow({ where: { id: eventB.id } })).toMatchObject({ status: EventStatus.DRAFT, title: `MCP writes ${suffix}` });
      expect(await prisma.rSVP.count({ where: { eventId: eventB.id } })).toBe(1);
      // A new event goes to the credential's organisation only.
      const created = dataOf(await call("create_draft_event", { title: "Tenant check", description: "D", startDateTime: "2035-06-01T10:00", endDateTime: "2035-06-01T11:00", timezone: "UTC", location: "Hall", idempotencyKey: key() }, "writerB"));
      expect((await prisma.event.findUniqueOrThrow({ where: { id: created.id } })).organisationId).toBe(orgB);
    });
  });

  describe("idempotency", () => {
    it("answers a repeat with the first answer, refuses the key for other arguments and stores no personal data", async () => {
      const event = await makeEvent(orgA);
      const person = { email: email("retry"), name: "Rae Retry" };
      const value = `mcp-${randomUUID()}`;
      const first = await call("create_registration", { eventId: event.id, ...person, idempotencyKey: value });
      const again = await call("create_registration", { eventId: event.id, name: person.name, email: person.email, idempotencyKey: value });
      expect(again.structuredContent).toEqual(first.structuredContent);
      expect(again._meta?.[MCP_REPLAYED_META]).toBe(true);
      expect(first._meta?.[MCP_REPLAYED_META]).toBeUndefined();
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
      expect(await prisma.auditEvent.count({ where: { action: "MANUAL_RSVP_CREATED", targetId: dataOf(first).id as string } })).toBe(1);
      expect(errorOf(await call("create_registration", { eventId: event.id, ...person, name: "Someone Else", idempotencyKey: value })).code).toBe("IDEMPOTENCY_KEY_REUSED");
      expect(errorOf(await call("cancel_registration", { eventId: event.id, registrationId: dataOf(first).id, idempotencyKey: value })).code).toBe("IDEMPOTENCY_KEY_REUSED");
      const stored = await prisma.apiIdempotencyKey.findFirstOrThrow({ where: { apiClientId: ids.writer, keyHash: new Uint8Array(idempotencyKeyDigest(value)) } });
      const row = JSON.stringify(stored);
      expect(row).not.toContain(value);
      expect(row).not.toContain(person.email);
      expect(row).not.toContain(person.name);
      // Keys are per client: another organisation's client may use the same value.
      const eventB = await makeEvent(orgB);
      expect(dataOf(await call("create_registration", { eventId: eventB.id, email: email("other"), name: "Other Client", idempotencyKey: value }, "writerB")).status).toBe(RsvpStatus.CONFIRMED);
    });

    it("is one request with the same /api/v1 write and key", async () => {
      const event = await makeEvent(orgA);
      const body = { email: email("cross-surface"), name: "Cross Surface" };
      const value = randomUUID();
      const viaMcp = dataOf(await call("create_registration", { eventId: event.id, ...body, idempotencyKey: value }));
      const response = await registerRoute(new Request(`https://yuyu.test/api/v1/events/${event.id}/registrations`, {
        method: "POST",
        headers: { Authorization: `Bearer ${credentials.writer}`, "Content-Type": "application/json", "Idempotency-Key": value },
        body: JSON.stringify(body),
      }), { params: Promise.resolve({ eventId: event.id }) });
      expect(response.status).toBe(201);
      expect(response.headers.get("Idempotent-Replayed")).toBe("true");
      expect(((await response.json()) as { data: { id: string } }).data.id).toBe(viaMcp.id);
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
    });

    it("matches the two surfaces on validated values: a padded name replays within MCP and is a reused key on /api/v1", async () => {
      const event = await makeEvent(orgA);
      const address = email("padded");
      const value = randomUUID();
      const first = dataOf(await call("create_registration", { eventId: event.id, email: address, name: "  Pat Padded  ", idempotencyKey: value }));
      // MCP fingerprints the trimmed arguments, so the trimmed name is the same request.
      const again = await call("create_registration", { eventId: event.id, email: address, name: "Pat Padded", idempotencyKey: value });
      expect(again._meta?.[MCP_REPLAYED_META]).toBe(true);
      expect(dataOf(again).id).toBe(first.id);
      // /api/v1 fingerprints the raw body, so the padded value there is another request: refused, never run twice.
      const response = await registerRoute(new Request(`https://yuyu.test/api/v1/events/${event.id}/registrations`, {
        method: "POST",
        headers: { Authorization: `Bearer ${credentials.writer}`, "Content-Type": "application/json", "Idempotency-Key": value },
        body: JSON.stringify({ email: address, name: "  Pat Padded  " }),
      }), { params: Promise.resolve({ eventId: event.id }) });
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
    });

    it("runs concurrent calls with one key exactly once", async () => {
      const event = await makeEvent(orgA);
      const value = randomUUID();
      const args = { eventId: event.id, email: email("race"), name: "Race Example", idempotencyKey: value };
      const connections = await Promise.all(Array.from({ length: 4 }, () => connect(credentials.writer!)));
      try {
        const results = (await Promise.all(connections.map((connection) => connection.callTool({ name: "create_registration", arguments: args })))) as ToolResult[];
        expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
        for (const result of results) {
          if (result.isError) expect(errorOf(result).code).toBe("IDEMPOTENCY_KEY_IN_USE");
        }
        const created = results.filter((result) => !result.isError);
        expect(created.length).toBeGreaterThanOrEqual(1);
        expect(new Set(created.map((result) => dataOf(result).id)).size).toBe(1);
      } finally {
        await Promise.all(connections.map((connection) => connection.close()));
      }
    });

    it("needs a well-formed key", async () => {
      const event = await makeEvent(orgA);
      for (const idempotencyKey of [undefined, "", "has space", "x".repeat(256)]) {
        const result = await call("create_registration", { eventId: event.id, email: email("key"), name: "Key Guest", ...(idempotencyKey === undefined ? {} : { idempotencyKey }) });
        expect(result.isError, String(idempotencyKey)).toBe(true);
      }
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
    });
  });

  describe("rate limits", () => {
    it("counts each write against the client's apiWrite limit and refuses past it before claiming the key", async () => {
      const event = await makeEvent(orgA);
      await call("create_registration", { eventId: event.id, email: email("counted"), name: "Counted Guest", idempotencyKey: key() });
      expect(limits.buckets).toContain("apiWrite");
      limits.buckets = [];
      await call("get_email_template", { kind: "layout" });
      expect(limits.buckets).not.toContain("apiWrite");

      limits.blocked.add("apiWrite");
      const value = randomUUID();
      const limited = await call("create_registration", { eventId: event.id, email: email("limited"), name: "Limited Guest", idempotencyKey: value });
      expect(errorOf(limited).code).toBe("RATE_LIMITED");
      // The seconds left in the client's apiWrite window, as /api/v1's Retry-After.
      expect(limited._meta?.["yuyu/retryAfterSeconds"]).toBe(30);
      expect(await prisma.apiIdempotencyKey.count({ where: { apiClientId: ids.writer, keyHash: new Uint8Array(idempotencyKeyDigest(value)) } })).toBe(0);
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
    });

    it("rate limits template checks per client", async () => {
      limits.blocked.add("emailTemplatePreview");
      const limited = await call("validate_email_template", { kind: "registration-confirmed", html: CONFIRMED_HTML });
      expect(errorOf(limited).code).toBe("RATE_LIMITED");
      // The check takes no idempotency key, so the hint never asks for one.
      expect(limited._meta?.["yuyu/retryAfterSeconds"]).toBe(30);
      expect(JSON.stringify(limited.content)).toContain("Retry after 30 seconds.");
      expect(JSON.stringify(limited.content)).not.toContain("idempotencyKey");
    });
  });

  describe("email templates", () => {
    it("lists the layout and every kind with their values and the organisation's state", async () => {
      const kinds = (await call("list_email_template_kinds", {})).structuredContent!.data as Array<Dto>;
      expect(kinds.map((kind) => kind.id).sort()).toEqual([...EMAIL_TEMPLATE_IDS].sort());
      const confirmed = kinds.find((kind) => kind.id === "registration-confirmed")!;
      expect(confirmed).toMatchObject({ required: ["ticketUrl"], customised: false, draftSavedAt: null, defaultSubject: expect.any(String) });
      expect(confirmed.values).toEqual(expect.arrayContaining([expect.objectContaining({ name: "ticketUrl", type: "secretUrl" })]));
      expect(kinds[0]).toMatchObject({ id: "layout", defaultSubject: null, required: ["content"] });
    });

    it("checks a template without saving anything", async () => {
      const before = { audits: await prisma.auditEvent.count({ where: { organisationId: orgA } }), drafts: await prisma.organisationEmailTemplateDraft.count({ where: { organisationId: orgA } }) };
      const missing = dataOf(await call("validate_email_template", { kind: "registration-confirmed", html: "<p>{{greeting}} {{nope}}</p>", subject: "Hi" }));
      expect(missing.ok).toBe(false);
      expect(missing.issues.filter((issue: { severity: string }) => issue.severity === "error").map((issue: { message: string }) => issue.message).join(" ")).toMatch(/ticketUrl[\s\S]*|nope/);
      const standard = standardContentPreset("registration-confirmed");
      const good = dataOf(await call("validate_email_template", { kind: "registration-confirmed", html: standard.html, subject: standard.subject }));
      expect(good).toMatchObject({ ok: true, kind: "registration-confirmed", fullDocument: false });
      const cleaned = dataOf(await call("validate_email_template", { kind: "registration-confirmed", html: `${CONFIRMED_HTML}<script>alert(1)</script>` }));
      expect(cleaned.ok).toBe(true);
      expect(cleaned.cleanedHtml).not.toContain("<script");
      // Without a subject, Yuyu's own subject for the email is checked.
      expect(cleaned.subject).toBe("RSVP Confirmed: {{event}}");
      expect(errorOf(await call("validate_email_template", { kind: "layout", html: LAYOUT_HTML, subject: "No" })).code).toBe("INVALID_REQUEST");
      expect(errorOf(await call("validate_email_template", { kind: "registration-confirmed", html: CONFIRMED_HTML, accentColor: "#112233" })).code).toBe("INVALID_REQUEST");
      expect(await prisma.auditEvent.count({ where: { organisationId: orgA } })).toBe(before.audits);
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { organisationId: orgA } })).toBe(before.drafts);
      expect(await prisma.organisationEmailTemplate.count({ where: { organisationId: orgA } })).toBe(0);
    });

    it("saves a draft that never changes the emails Yuyu sends, audited as the client without the template text", async () => {
      const saved = await call("save_email_template_draft", { kind: "registration-confirmed", html: CONFIRMED_HTML, subject: "Your place at {{event}}", idempotencyKey: key() });
      const data = dataOf(saved);
      expect(data).toMatchObject({ kind: "registration-confirmed", active: false, fullDocument: false, editorPath: `/dashboard/${slugA}/settings/email-templates/registration-confirmed` });
      const draft = await prisma.organisationEmailTemplateDraft.findUniqueOrThrow({ where: { organisationId_kind: { organisationId: orgA, kind: "registration-confirmed" } } });
      expect(draft).toMatchObject({ subject: "Your place at {{event}}", savedByApiClientId: ids.writer });
      expect(await prisma.organisationEmailTemplate.count({ where: { organisationId: orgA } })).toBe(0);
      // Delivery reads only saved templates: the draft is not sent.
      expect(await organisationEmail(orgA, "registration-confirmed", { ticketUrl: "https://events.example.org/t/example", event: "Example" })).toBeNull();
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "EMAIL_TEMPLATE_DRAFT_SAVED", targetId: draft.id } });
      expect(audit).toMatchObject({ actorApiClientId: ids.writer, actorUserId: null, organisationId: orgA, metadata: { kind: "registration-confirmed", bytes: expect.any(Number), fullDocument: false } });
      expect(JSON.stringify(audit)).not.toContain("See you at");

      const read = dataOf(await call("get_email_template", { kind: "registration-confirmed" }));
      expect(read).toMatchObject({ kind: "registration-confirmed", saved: null, draft: { subject: "Your place at {{event}}", html: expect.stringContaining("{{ticketUrl}}") }, standard: { html: expect.any(String), subject: expect.any(String) } });
      const listed = ((await call("list_email_template_kinds", {})).structuredContent!.data as Array<Dto>).find((kind) => kind.id === "registration-confirmed");
      expect(listed).toMatchObject({ customised: false, draftSavedAt: data.savedAt });

      // A newer save replaces the draft; a layout keeps its colour.
      const replaced = dataOf(await call("save_email_template_draft", { kind: "registration-confirmed", html: CONFIRMED_HTML.replace("See you", "Welcome"), idempotencyKey: key() }));
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { organisationId: orgA, kind: "registration-confirmed" } })).toBe(1);
      expect(replaced.savedAt >= data.savedAt).toBe(true);
      const layout = standardLayoutPreset();
      expect(dataOf(await call("save_email_template_draft", { kind: "layout", html: layout.html, accentColor: "#0f766e", idempotencyKey: key() }))).toMatchObject({ kind: "layout", active: false });
      expect(await prisma.organisationEmailTemplateDraft.findUniqueOrThrow({ where: { organisationId_kind: { organisationId: orgA, kind: "layout" } } })).toMatchObject({ accentColor: "#0F766E", subject: null });
    });

    it("refuses a draft with errors, saving nothing, and keeps other organisations' drafts apart", async () => {
      const before = await prisma.organisationEmailTemplateDraft.count({ where: { organisationId: orgA } });
      const refused = errorOf(await call("save_email_template_draft", { kind: "team-created", html: "<p>{{greeting}}</p>", subject: "Team", idempotencyKey: key() }));
      expect(refused.code).toBe("INVALID_REQUEST");
      expect(refused.fieldErrors?.template?.join(" ")).toContain("{{manageUrl}}");
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { organisationId: orgA } })).toBe(before);

      await call("save_email_template_draft", { kind: "registration-waitlisted", html: "<p>{{greeting}} You are on the waitlist for {{event}}.</p>", idempotencyKey: key() });
      const fromB = dataOf(await call("get_email_template", { kind: "registration-waitlisted" }, "writerB"));
      expect(fromB).toMatchObject({ draft: null, saved: null });
      const kindsB = (await call("list_email_template_kinds", {}, "writerB")).structuredContent!.data as Array<Dto>;
      expect(kindsB.every((kind) => kind.draftSavedAt === null)).toBe(true);
    });

    it("keeps one draft per kind when two assistants save the first one at once", async () => {
      const results = await Promise.all(Array.from({ length: 4 }, (_, index) =>
        call("save_email_template_draft", { kind: "feedback-certificate", html: `<p>{{greeting}} Version ${index}: <a href="{{certificateUrl}}">certificate</a></p>`, idempotencyKey: key() })));
      expect(results.every((result) => !result.isError)).toBe(true);
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { organisationId: orgA, kind: "feedback-certificate" } })).toBe(1);
    });

    it("lets a member with emailTemplates.manage review a draft and save it, which removes that draft", async () => {
      const saved = dataOf(await call("save_email_template_draft", { kind: "registration-pending", html: "<p>{{greeting}} Your request for {{event}} is with the organisers.</p>", subject: "Request received", idempotencyKey: key() }));
      const draft = await prisma.organisationEmailTemplateDraft.findUniqueOrThrow({ where: { organisationId_kind: { organisationId: orgA, kind: "registration-pending" } } });
      // A save from a stale copy (the assistant saved again since) keeps the newer draft.
      identity.id = users.admin!;
      const stale = await saveEmailTemplate({ organisationSlug: slugA, kind: "registration-pending", html: draft.html, subject: draft.subject, fromDraft: { id: draft.id, savedAt: new Date(Date.parse(saved.savedAt) - 1000).toISOString() } });
      expect(stale.ok).toBe(true);
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { id: draft.id } })).toBe(1);
      const used = await saveEmailTemplate({ organisationSlug: slugA, kind: "registration-pending", html: draft.html, subject: draft.subject, fromDraft: { id: draft.id, savedAt: saved.savedAt } });
      expect(used.ok).toBe(true);
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { id: draft.id } })).toBe(0);
      expect(await prisma.organisationEmailTemplate.findUniqueOrThrow({ where: { organisationId_kind: { organisationId: orgA, kind: "registration-pending" } } })).toMatchObject({ subject: "Request received", updatedByUserId: users.admin });
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgA, action: "EMAIL_TEMPLATE_UPDATED" }, orderBy: { createdAt: "desc" } });
      expect(audit).toMatchObject({ actorUserId: users.admin, metadata: { kind: "registration-pending", fromAssistantDraft: true } });
    });

    it("lets only members with emailTemplates.manage discard a draft", async () => {
      await call("save_email_template_draft", { kind: "submission-received", html: "<p>{{greeting}} We have your project for {{event}}.</p>", idempotencyKey: key() });
      const draft = await prisma.organisationEmailTemplateDraft.findUniqueOrThrow({ where: { organisationId_kind: { organisationId: orgA, kind: "submission-received" } } });
      for (const who of ["member", "adminB"]) {
        identity.id = users[who]!;
        expect(await discardEmailTemplateDraft({ organisationSlug: slugA, kind: "submission-received", draftId: draft.id }), who).toMatchObject({ ok: false });
      }
      identity.id = "";
      expect(await discardEmailTemplateDraft({ organisationSlug: slugA, kind: "submission-received", draftId: draft.id })).toMatchObject({ ok: false });
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { id: draft.id } })).toBe(1);
      identity.id = users.owner!;
      expect(await discardEmailTemplateDraft({ organisationSlug: slugA, kind: "submission-received", draftId: draft.id })).toEqual({ ok: true });
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { id: draft.id } })).toBe(0);
      expect(await prisma.auditEvent.findFirst({ where: { action: "EMAIL_TEMPLATE_DRAFT_DISCARDED", targetId: draft.id } })).toMatchObject({ actorUserId: users.owner });
    });

    it("checks the catalogue permission for a person and the scope for a client in the draft core", async () => {
      const input = { organisationSlug: slugA, kind: "registration-declined", html: "<p>{{greeting}} Sorry, {{event}} is full.</p>" };
      expect(await saveEmailTemplateDraftForActor(userActor(users.member!), input)).toMatchObject({ ok: false, error: EMAIL_TEMPLATE_DRAFT_REFUSAL });
      expect(await saveEmailTemplateDraftForActor(userActor(users.adminB!), input)).toMatchObject({ ok: false, error: EMAIL_TEMPLATE_DRAFT_REFUSAL });
      expect(await saveEmailTemplateDraftForActor(userActor(users.admin!), input)).toMatchObject({ ok: true });
      expect(await saveEmailTemplateDraftForActor({ kind: "apiClient", apiClientId: ids.reader!, organisationId: orgA, scopes: new Set(["email_templates:read"]) }, input)).toMatchObject({ ok: false, code: "INSUFFICIENT_SCOPE" });
      // A client never reaches another organisation by slug.
      expect(await saveEmailTemplateDraftForActor({ kind: "apiClient", apiClientId: ids.writerB!, organisationId: orgB, scopes: new Set(WRITE_SCOPES) }, input)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    });

    it("refuses malformed draft rows in the database itself", async () => {
      await expect(prisma.organisationEmailTemplateDraft.create({ data: { organisationId: orgA, kind: "Bad Kind!", html: "<p>x</p>" } })).rejects.toThrow();
      await expect(prisma.organisationEmailTemplateDraft.create({ data: { organisationId: orgA, kind: "group-booking", html: "" } })).rejects.toThrow();
      await expect(prisma.organisationEmailTemplateDraft.create({ data: { organisationId: orgA, kind: "group-booking", html: "<p>x</p>", accentColor: "red" } })).rejects.toThrow();
      await expect(prisma.organisationEmailTemplateDraft.create({ data: { organisationId: orgA, kind: "group-booking", html: "x".repeat(100_001) } })).rejects.toThrow();
    });

    it("clears the saving client when it is deleted, and goes with its organisation", async () => {
      const temp = await prisma.organisation.create({ data: { name: "MCP temp", slug: `mcp-writes-temp-${suffix}` } });
      const client = await prisma.apiClient.create({ data: { organisationId: temp.id, name: "Temp" } });
      const draft = await prisma.organisationEmailTemplateDraft.create({ data: { organisationId: temp.id, kind: "layout", html: "<p>{{content}}</p>", savedByApiClientId: client.id } });
      await prisma.apiClient.delete({ where: { id: client.id } });
      expect(await prisma.organisationEmailTemplateDraft.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ savedByApiClientId: null });
      await prisma.organisation.delete({ where: { id: temp.id } });
      expect(await prisma.organisationEmailTemplateDraft.count({ where: { id: draft.id } })).toBe(0);
    });
  });

  it("records usage per write tool, counts only", async () => {
    await prisma.mcpUsageDay.deleteMany({ where: { organisationId: orgA } });
    const event = await makeEvent(orgA);
    const fresh = await connect(credentials.writer!);
    try {
      await fresh.callTool({ name: "create_registration", arguments: { eventId: event.id, email: email("usage"), name: "Usage Guest", idempotencyKey: key() } });
      await fresh.callTool({ name: "validate_email_template", arguments: { kind: "registration-confirmed", html: CONFIRMED_HTML } });
    } finally {
      await fresh.close();
    }
    for (const task of deferred.tasks.splice(0)) await task();
    const rows = await prisma.mcpUsageDay.findMany({ where: { organisationId: orgA }, orderBy: { tool: "asc" } });
    expect(rows.map((row) => [row.tool, row.calls])).toEqual([["create_registration", 1], ["validate_email_template", 1]]);
  });
});
