import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventStatus, MembershipRole, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generateApiCredential } from "@/lib/api/v1/credentialSecret";

/*
 * Settings → AI assistants (MCP) in the browser (docs/MCP.md): MCP is off
 * until the owner turns it on and picks tool groups; an MCP client with an
 * mcp:use credential is refused before and reads events after, over real
 * HTTP through the proxy; turning it off refuses the next call; an admin
 * never reaches the page.
 */

// The credential must never land in a trace.
test.use({ trace: "off" });
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `mcp-ui-${suffix.slice(0, 20)}`;
const password = "mcp-settings-browser-password";
const ownerEmail = `mcp-owner-${suffix}@example.test`;
const adminEmail = `mcp-admin-${suffix}@example.test`;
const guestEmail = `mcp-guest-${suffix}@example.test`;
const ipBase = `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;
let organisationId = "";
const userIds: string[] = [];
let eventId = "";
let token = "";

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `MCP UI ${suffix.slice(0, 8)}`, slug: orgSlug } });
  organisationId = organisation.id;
  const passwordHash = await bcrypt.hash(password, 12);
  for (const [email, role] of [[ownerEmail, MembershipRole.OWNER], [adminEmail, MembershipRole.ADMIN]] as const) {
    const user = await prisma.user.create({ data: { email, name: `MCP ${role.toLowerCase()}`, passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role } } } });
    userIds.push(user.id);
  }
  const event = await prisma.event.create({
    data: { organisationId, title: "MCP browser event", slug: `mcp-browser-${suffix}`, startDateTime: new Date("2030-04-01T09:00:00.000Z"), endDateTime: new Date("2030-04-01T17:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED },
  });
  eventId = event.id;
  await prisma.rSVP.create({ data: { eventId, attendeeKey: `guest:${guestEmail}`, guestEmail, guestName: "Browser Guest", status: RsvpStatus.CONFIRMED } });
  const apiClient = await prisma.apiClient.create({ data: { organisationId, name: "Assistant", scopes: { create: [{ scope: "mcp:use" }, { scope: "events:read" }, { scope: "registrations:read" }] } } });
  const credentialId = `cr${suffix.slice(0, 30)}mc`;
  const credential = generateApiCredential(credentialId);
  await prisma.apiCredential.create({ data: { id: credentialId, apiClientId: apiClient.id, name: "Primary", secretHash: credential.secretHash } });
  token = credential.token;
});

test.afterAll(async () => {
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

async function signIn(page: Page, email: string, ip: string) {
  await page.context().setExtraHTTPHeaders({ "cf-connecting-ip": ip });
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(email);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

async function mcpClient(baseURL: string, ip: string) {
  const client = new Client({ name: "yuyu-e2e", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/api/mcp", baseURL), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, "cf-connecting-ip": ip } },
  });
  await client.connect(transport);
  return client;
}

test("an owner turns AI assistants on, and an MCP client reads events only then", async ({ page, baseURL }) => {
  await expect(mcpClient(baseURL!, `${ipBase}.30`)).rejects.toThrow();

  await signIn(page, ownerEmail, `${ipBase}.31`);
  await page.goto(`/dashboard/${orgSlug}/settings`);
  await expect(page.getByRole("heading", { name: "AI assistants (MCP)" })).toBeVisible();
  await page.getByRole("link", { name: "Manage AI assistants" }).click();
  await expect(page).toHaveURL(new RegExp(`/dashboard/${orgSlug}/settings/mcp$`));
  await expect(page.getByRole("heading", { name: "AI assistants (MCP)", level: 1 })).toBeVisible();
  await expect(page.getByText("1 client with mcp:use")).toBeVisible();
  await expect(page.getByText(/\/api\/mcp$/).first()).toBeVisible();

  await page.getByRole("switch", { name: /Allow AI assistants/ }).click();
  await page.getByRole("checkbox", { name: /Events and programme/ }).click();
  await page.getByRole("button", { name: "Save" }).click();
  // The form's own live region (the toast has another).
  await expect(page.getByRole("region", { name: "Access" }).getByRole("status")).toHaveText("AI assistant settings saved.");
  await expect.poll(async () => (await prisma.organisationMcpSettings.findUnique({ where: { organisationId } }))?.toolGroups).toEqual(["events"]);

  const client = await mcpClient(baseURL!, `${ipBase}.32`);
  try {
    const { tools } = await client.listTools();
    // registrations:read is granted, but the Registrations group is not allowed.
    expect(tools.map((tool) => tool.name).sort()).toEqual(["get_event", "list_events"]);
    const events = await client.callTool({ name: "list_events", arguments: {} });
    expect(JSON.stringify(events)).toContain("MCP browser event");
    expect(JSON.stringify(events)).not.toContain(guestEmail);
    // The guide is a file read at run time: this fails if the standalone build stops tracing it.
    const guide = await client.readResource({ uri: "yuyu://guides/email-templates" });
    expect(guide.contents[0]?.mimeType).toBe("text/markdown");
    expect(String((guide.contents[0] as { text?: string }).text ?? "")).toContain("# Email templates: reference for AI agents");
  } finally {
    await client.close();
  }

  // Recent use: counts only, recorded after the response.
  await expect.poll(async () => (await prisma.mcpUsageDay.findMany({ where: { organisationId }, select: { tool: true } })).map((row) => row.tool)).toContain("list_events");
  await page.reload();
  const usage = page.getByRole("region", { name: "Calls per tool in the last 30 days" });
  await expect(usage.getByRole("cell", { name: "list_events" })).toBeVisible();

  // Off again: the next call is refused.
  await page.getByRole("switch", { name: /Allow AI assistants/ }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await prisma.organisationMcpSettings.findUnique({ where: { organisationId } }))?.enabled).toBe(false);
  await expect(mcpClient(baseURL!, `${ipBase}.33`)).rejects.toThrow();
});

test("an admin never reaches the AI assistants page", async ({ page }) => {
  await signIn(page, adminEmail, `${ipBase}.34`);
  await page.goto(`/dashboard/${orgSlug}/settings`);
  await expect(page.getByRole("heading", { name: "AI assistants (MCP)" })).toHaveCount(0);
  await page.goto(`/dashboard/${orgSlug}/settings/mcp`);
  await expect(page).toHaveURL(new RegExp(`/dashboard/${orgSlug}$`));
});
