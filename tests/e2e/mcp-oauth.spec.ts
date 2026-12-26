import crypto, { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventStatus, MembershipRole, PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/*
 * MCP OAuth in the browser (docs/MCP.md, "OAuth for hosted assistants"): an
 * assistant registers and starts a PKCE request; the signed-in owner allows
 * it on the consent page for their organisation and is sent back with a
 * code; the assistant exchanges it and lists tools over HTTP; the owner sees
 * the connection on Account → Connected apps and the AI assistants page,
 * disconnects it, and the token stops working.
 */

// Codes and tokens must never land in a trace.
test.use({ trace: "off" });
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `mcp-oauth-${suffix.slice(0, 20)}`;
const orgName = `OAuth UI ${suffix.slice(0, 8)}`;
const password = "mcp-oauth-browser-password";
const ownerEmail = `mcp-oauth-owner-${suffix}@example.test`;
const redirectUri = "https://assistant.example/oauth/callback";
const assistantName = `E2E assistant ${suffix.slice(0, 6)}`;
const ipBase = `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;
let organisationId = "";
let ownerId = "";

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: orgName, slug: orgSlug } });
  organisationId = organisation.id;
  const owner = await prisma.user.create({ data: { email: ownerEmail, name: "OAuth owner", passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date(), memberships: { create: { organisationId, role: MembershipRole.OWNER } } } });
  ownerId = owner.id;
  await prisma.event.create({ data: { organisationId, title: "OAuth browser event", slug: `oauth-browser-${suffix}`, startDateTime: new Date("2030-04-01T09:00:00.000Z"), endDateTime: new Date("2030-04-01T17:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED } });
  await prisma.organisationMcpSettings.create({ data: { organisationId, enabled: true, toolGroups: ["events"] } });
});

test.afterAll(async () => {
  await prisma.mcpOAuthClient.deleteMany({ where: { clientName: assistantName } });
  if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
  await prisma.$disconnect();
});

async function signIn(page: Page, ip: string) {
  await page.context().setExtraHTTPHeaders({ "cf-connecting-ip": ip });
  await page.request.get("/api/auth/csrf");
  await page.goto("/login?callbackUrl=%2Fdashboard");
  await page.getByRole("textbox", { name: /^Email/ }).fill(ownerEmail);
  await page.locator('input[type="password"]:visible').fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

function pkce() {
  const verifier = crypto.randomBytes(48).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
}

async function mcpClient(baseURL: string, accessToken: string, ip: string) {
  const client = new Client({ name: "yuyu-oauth-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", baseURL), { requestInit: { headers: { Authorization: `Bearer ${accessToken}`, "cf-connecting-ip": ip } } }));
  return client;
}

test("a member allows an assistant for one organisation, and disconnects it again", async ({ page, baseURL, request }) => {
  const headers = { "cf-connecting-ip": `${ipBase}.40` };
  // The assistant discovers Yuyu from the MCP endpoint's challenge.
  const challenge = await request.post("/api/mcp", { headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
  expect(challenge.status()).toBe(401);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers()["www-authenticate"] ?? "")?.[1];
  expect(metadataUrl).toMatch(/\/\.well-known\/oauth-protected-resource\/api\/mcp$/);
  const resourceMetadata = await (await request.get(new URL(metadataUrl!).pathname, { headers })).json() as { resource: string; scopes_supported: string[] };
  const serverMetadata = await (await request.get("/.well-known/oauth-authorization-server", { headers })).json() as { authorization_endpoint: string; code_challenge_methods_supported: string[] };
  expect(serverMetadata.code_challenge_methods_supported).toEqual(["S256"]);

  const registered = await request.post("/api/mcp/oauth/register", { headers, data: { redirect_uris: [redirectUri], client_name: assistantName, token_endpoint_auth_method: "none" } });
  expect(registered.status()).toBe(201);
  const { client_id: clientId } = await registered.json() as { client_id: string };

  const { verifier, challenge: codeChallenge } = pkce();
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge, code_challenge_method: "S256", state: "e2e-state", scope: resourceMetadata.scopes_supported.join(" "), resource: resourceMetadata.resource });

  // The browser's trip back to the assistant is caught here instead of leaving the test.
  let returnedTo = "";
  await page.route("https://assistant.example/**", async (route) => {
    returnedTo = route.request().url();
    await route.fulfill({ status: 200, contentType: "text/plain", body: "Back at the assistant" });
  });

  await signIn(page, `${ipBase}.41`);
  await page.goto(`${new URL(serverMetadata.authorization_endpoint).pathname}?${query.toString()}`);
  await expect(page.getByRole("heading", { name: `Connect “${assistantName}”?` })).toBeVisible();
  await expect(page.getByText("assistant.example", { exact: true })).toBeVisible();
  // One organisation where MCP is on: chosen already.
  await expect(page.getByRole("radio", { name: new RegExp(orgName) })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /mcp:use/ })).toBeDisabled();
  await page.getByRole("checkbox", { name: /checkins:read/ }).click();
  await page.getByRole("button", { name: "Allow" }).click();
  await expect.poll(() => returnedTo).toContain("code=");

  const returned = new URL(returnedTo);
  expect(returned.searchParams.get("state")).toBe("e2e-state");
  const exchanged = await request.post("/api/mcp/oauth/token", { headers, form: { grant_type: "authorization_code", code: returned.searchParams.get("code")!, redirect_uri: redirectUri, code_verifier: verifier, client_id: clientId, resource: resourceMetadata.resource } });
  expect(exchanged.status()).toBe(200);
  const tokens = await exchanged.json() as { access_token: string; scope: string };
  expect(tokens.scope.split(" ")).not.toContain("checkins:read");

  const assistant = await mcpClient(baseURL!, tokens.access_token, `${ipBase}.42`);
  try {
    // Only the owner's allowed group (events) is offered: no registration tools, although the owner holds their scopes.
    expect((await assistant.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["get_event", "get_feedback_summary", "get_programme", "list_events", "list_series", "list_series_dates"]);
    expect(JSON.stringify(await assistant.callTool({ name: "list_events", arguments: {} }))).toContain("OAuth browser event");
  } finally {
    await assistant.close();
  }

  await page.goto(`/dashboard/${orgSlug}/settings/mcp`);
  const members = page.getByRole("region", { name: "Connected members" });
  await expect(members.getByText(assistantName)).toBeVisible();

  await page.goto("/account/connected-apps");
  const apps = page.getByRole("region", { name: "Connected apps" });
  await expect(apps.getByText(assistantName)).toBeVisible();
  await expect(apps.getByText(orgName)).toBeVisible();
  await apps.getByRole("button", { name: new RegExp(`^Disconnect: ${assistantName}`) }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(apps.getByText("You haven't connected any AI assistants.")).toBeVisible();
  await expect(mcpClient(baseURL!, tokens.access_token, `${ipBase}.43`)).rejects.toThrow();
});
