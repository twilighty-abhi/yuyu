import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generateApiCredential } from "@/lib/api/v1/credentialSecret";

/*
 * MCP tools that change data, end to end (docs/MCP.md, roadmap 8.2 part B):
 * the owner allows the "Change registrations" and "Email templates" groups
 * in the browser; an MCP client registers someone over real HTTP and saves
 * an email template draft, which changes no email; an admin finds the draft
 * in the email templates settings, reviews it in the editor and saves it,
 * which puts it in use and removes the draft; another draft is discarded.
 */

// The credential must never land in a trace.
test.use({ trace: "off" });
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `mcp-writes-${suffix.slice(0, 20)}`;
const password = "mcp-write-tools-browser-password";
const ownerEmail = `mcp-w-owner-${suffix}@example.test`;
const adminEmail = `mcp-w-admin-${suffix}@example.test`;
const guestEmail = `mcp-w-guest-${suffix}@example.test`;
const ipBase = `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;
const DRAFT_HTML = '<h2>Welcome aboard, {{greeting}}</h2><p>Your place at {{event}} is confirmed.</p><p><a href="{{ticketUrl}}">Open your ticket</a></p>';
let organisationId = "";
const userIds: string[] = [];
let eventId = "";
let token = "";

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `MCP writes ${suffix.slice(0, 8)}`, slug: orgSlug } });
  organisationId = organisation.id;
  const passwordHash = await bcrypt.hash(password, 12);
  for (const [email, role] of [[ownerEmail, MembershipRole.OWNER], [adminEmail, MembershipRole.ADMIN]] as const) {
    const user = await prisma.user.create({ data: { email, name: `MCP ${role.toLowerCase()}`, passwordHash, emailVerified: new Date(), memberships: { create: { organisationId, role } } } });
    userIds.push(user.id);
  }
  const event = await prisma.event.create({
    data: {
      organisationId, title: "MCP writes event", slug: `mcp-writes-${suffix}`, startDateTime: new Date("2030-04-01T09:00:00.000Z"), endDateTime: new Date("2030-04-01T17:00:00.000Z"),
      timezone: "UTC", status: EventStatus.PUBLISHED, page: { create: { isPublished: true } },
    },
  });
  eventId = event.id;
  const scopes = ["mcp:use", "registrations:write", "email_templates:read", "email_templates:write"];
  const apiClient = await prisma.apiClient.create({ data: { organisationId, name: "Drafting assistant", scopes: { create: scopes.map((scope) => ({ scope })) } } });
  const credentialId = `cr${suffix.slice(0, 30)}mw`;
  const credential = generateApiCredential(credentialId);
  await prisma.apiCredential.create({ data: { id: credentialId, apiClientId: apiClient.id, name: "Primary", secretHash: credential.secretHash } });
  token = credential.token;
});

test.afterAll(async () => {
  await prisma.outboxMessage.deleteMany({ where: { payload: { path: ["to"], equals: guestEmail } } });
  if (organisationId) {
    await prisma.auditEvent.deleteMany({ where: { organisationId } });
    await prisma.organisation.delete({ where: { id: organisationId } });
  }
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
  const client = new Client({ name: "yuyu-e2e-writes", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/api/mcp", baseURL), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, "cf-connecting-ip": ip } },
  });
  await client.connect(transport);
  return client;
}

type ToolResult = { isError?: boolean; structuredContent?: { data?: Record<string, unknown> }; content: Array<{ type: string; text?: string }> };

test("an owner allows changes, and an assistant registers someone and saves a draft that changes no email", async ({ page, baseURL }) => {
  await signIn(page, ownerEmail, `${ipBase}.40`);
  await page.goto(`/dashboard/${orgSlug}/settings/mcp`);
  await page.getByRole("switch", { name: /Allow AI assistants/ }).click();
  await expect(page.getByRole("checkbox", { name: /Change registrations/ })).toBeVisible();
  await expect(page.getByText(/Changes data: Register people/)).toBeVisible();
  await page.getByRole("checkbox", { name: /Change registrations/ }).click();
  await page.getByRole("checkbox", { name: /^Email templates/ }).click();
  await page.getByRole("checkbox", { name: /^Save email template drafts/ }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("region", { name: "Access" }).getByRole("status")).toHaveText("AI assistant settings saved.");
  await expect.poll(async () => (await prisma.organisationMcpSettings.findUnique({ where: { organisationId } }))?.toolGroups).toEqual(["registration_changes", "email_templates", "email_template_changes"]);

  const client = await mcpClient(baseURL!, `${ipBase}.41`);
  try {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["create_registration", "get_email_template", "list_email_template_kinds", "save_email_template_draft", "validate_email_template"]);
    const registered = (await client.callTool({ name: "create_registration", arguments: { eventId, email: guestEmail, name: "Browser Guest", idempotencyKey: randomUUID() } })) as ToolResult;
    expect(registered.isError).toBeFalsy();
    expect(registered.structuredContent?.data).toMatchObject({ status: "CONFIRMED", notified: false });
    expect(JSON.stringify(registered)).not.toContain(guestEmail);

    const checked = (await client.callTool({ name: "validate_email_template", arguments: { kind: "registration-confirmed", html: DRAFT_HTML } })) as ToolResult;
    expect(checked.structuredContent?.data).toMatchObject({ ok: true });
    const saved = (await client.callTool({ name: "save_email_template_draft", arguments: { kind: "registration-confirmed", html: DRAFT_HTML, subject: "You're in: {{event}}", idempotencyKey: randomUUID() } })) as ToolResult;
    expect(saved.structuredContent?.data).toMatchObject({ active: false, editorPath: `/dashboard/${orgSlug}/settings/email-templates/registration-confirmed` });
    const waitlisted = (await client.callTool({ name: "save_email_template_draft", arguments: { kind: "registration-waitlisted", html: "<p>{{greeting}} You are on the waitlist for {{event}}.</p>", idempotencyKey: randomUUID() } })) as ToolResult;
    expect(waitlisted.isError).toBeFalsy();
  } finally {
    await client.close();
  }
  expect(await prisma.organisationEmailTemplate.count({ where: { organisationId } })).toBe(0);
  expect(await prisma.organisationEmailTemplateDraft.count({ where: { organisationId } })).toBe(2);
});

test("an admin reviews an assistant's draft in the editor and saves it, and discards another", async ({ page }) => {
  await signIn(page, adminEmail, `${ipBase}.42`);
  await page.goto(`/dashboard/${orgSlug}/settings/email-templates`);
  const confirmedRow = page.getByRole("link", { name: /Registration confirmed/ });
  await expect(confirmedRow.getByText("Draft to review")).toBeVisible();
  await confirmedRow.click();
  await expect(page).toHaveURL(new RegExp(`/settings/email-templates/registration-confirmed$`));

  const callout = page.getByText("Draft from an AI assistant");
  await expect(callout).toBeVisible();
  await expect(page.getByText("Drafting assistant")).toBeVisible();
  await page.getByRole("button", { name: "Review draft" }).click();
  await expect(page.getByRole("textbox", { name: "HTML" })).toHaveValue(DRAFT_HTML);
  await expect(page.getByRole("textbox", { name: "Subject" })).toHaveValue("You're in: {{event}}");
  await expect(page.getByText(/It is in the editor now/)).toBeVisible();
  await page.getByRole("button", { name: "Save and use" }).click();
  await expect.poll(async () => (await prisma.organisationEmailTemplate.findFirst({ where: { organisationId, kind: "registration-confirmed" } }))?.subject).toBe("You're in: {{event}}");
  await expect.poll(async () => prisma.organisationEmailTemplateDraft.count({ where: { organisationId, kind: "registration-confirmed" } })).toBe(0);
  await expect(page.getByText("Draft from an AI assistant")).toHaveCount(0);

  await page.goto(`/dashboard/${orgSlug}/settings/email-templates/registration-waitlisted`);
  await page.getByRole("button", { name: "Discard draft" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard draft" }).click();
  await expect.poll(async () => prisma.organisationEmailTemplateDraft.count({ where: { organisationId, kind: "registration-waitlisted" } })).toBe(0);
  await expect(page.getByText("Draft from an AI assistant")).toHaveCount(0);
  expect(await prisma.organisationEmailTemplate.count({ where: { organisationId, kind: "registration-waitlisted" } })).toBe(0);
});
