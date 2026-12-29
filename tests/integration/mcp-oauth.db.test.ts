import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { AuthorizationServerMetadata, OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

// The instance origin every OAuth document and token is bound to.
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.REDIS_URL = "";
process.env.AUTH_SECRET ||= "integration-auth-secret-with-at-least-32-characters";
process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 9).toString("base64");

const deferred = vi.hoisted(() => ({ tasks: [] as Array<() => unknown> }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    deferred.tasks.push(task);
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
}));

import { prisma } from "@/lib/db";
import { POST as MCP_POST } from "@/app/api/mcp/route";
import { GET as PRM_GET } from "@/app/.well-known/oauth-protected-resource/api/mcp/route";
import { GET as PRM_ROOT_GET } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as AS_GET } from "@/app/.well-known/oauth-authorization-server/route";
import { POST as REGISTER_POST } from "@/app/api/mcp/oauth/register/route";
import { POST as TOKEN_POST } from "@/app/api/mcp/oauth/token/route";
import { POST as REVOKE_POST } from "@/app/api/mcp/oauth/revoke/route";
import {
  CONSENT_MFA,
  CONSENT_REAUTH,
  CONSENT_REFUSAL,
  approveMcpAuthorization,
  authorizationParamsFrom,
  checkAuthorizationRequest,
  denyMcpAuthorization,
  loadConnectableOrganisations,
  memberHasLiveMcpGrant,
  MCP_OAUTH_REGISTRATION_PAUSED,
  MCP_OAUTH_UNUSED_CLIENT_CEILING,
  type AuthorizationRequestParams,
} from "@/lib/core/mcpOAuth";
import {
  CONNECTION_NOT_FOUND,
  CONNECTION_REFUSAL,
  listOrganisationMcpConnections,
  listOwnMcpConnections,
  revokeMcpGrantsForMembership,
  revokeOrganisationMcpConnection,
  revokeOwnMcpConnection,
} from "@/lib/core/mcpConnections";
import { revokeAllSessionsForUser } from "@/lib/core/accountSecurity";
import { confirmPasswordReset } from "@/app/actions/password-reset";
import { purgeMcpOAuthData } from "@/lib/mcp/oauth/cleanup";
import { loadConnectedApps } from "@/lib/personalData/exportLoaders";
import { MCP_OAUTH_SCOPES } from "@/lib/mcp/oauth/scopes";
import { createMfaEnrollment, encryptMfaSecret } from "@/lib/mfa";

/*
 * OAuth for hosted AI assistants on the MCP server (docs/MCP.md, roadmap 8.2
 * part C), driven by the official MCP SDK's OAuth client functions against
 * the route handlers: discovery, dynamic registration, PKCE, the consent
 * core, code exchange, refresh rotation and reuse detection, revocation;
 * the member's current permissions intersected with granted scopes;
 * cross-tenant refusals; removed members, revoked grants and sign out
 * everywhere; concurrency; clean-up and the personal export.
 */

const ORIGIN = "https://yuyu.test";
const ENDPOINT = `${ORIGIN}/api/mcp`;
const REDIRECT = "https://assistant.example/oauth/callback";
const suffix = randomUUID().replace(/-/g, "");
const users: Record<string, string> = {};
const ids: Record<string, string> = {};
let orgA = "";
let orgB = "";

/** Every OAuth and MCP route, as the SDK's fetch. */
async function routeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const incoming = new Request(input, init);
  const body = incoming.method === "POST" ? await incoming.text() : undefined;
  const request = new Request(incoming.url, { method: incoming.method, headers: incoming.headers, body });
  const path = new URL(request.url).pathname;
  if (path === "/.well-known/oauth-protected-resource/api/mcp") return PRM_GET(request);
  if (path === "/.well-known/oauth-protected-resource") return PRM_ROOT_GET(request);
  if (path === "/.well-known/oauth-authorization-server") return AS_GET(request);
  if (path === "/api/mcp/oauth/register") return REGISTER_POST(request);
  if (path === "/api/mcp/oauth/token") return TOKEN_POST(request);
  if (path === "/api/mcp/oauth/revoke") return REVOKE_POST(request);
  if (path === "/api/mcp") return MCP_POST(request);
  return new Response("Not found", { status: 404 });
}

let metadata: AuthorizationServerMetadata;
let resource: URL;

async function register(overrides: Record<string, unknown> = {}): Promise<OAuthClientInformationFull> {
  return registerClient(ORIGIN, {
    metadata,
    clientMetadata: { redirect_uris: [REDIRECT], client_name: "Test assistant", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], ...overrides } as never,
    fetchFn: routeFetch,
  });
}

/** Starts an authorization request as the SDK builds it and returns its query and the PKCE verifier. */
async function startFlow(client: OAuthClientInformationFull, scope = MCP_OAUTH_SCOPES.join(" "), redirectUrl = REDIRECT) {
  const { authorizationUrl, codeVerifier } = await startAuthorization(ORIGIN, { metadata, clientInformation: client, redirectUrl, scope, state: "state-123", resource });
  const params = authorizationParamsFrom(Object.fromEntries(authorizationUrl.searchParams)) as AuthorizationRequestParams;
  return { params, codeVerifier };
}

async function consent(userKey: string, params: AuthorizationRequestParams, organisationId: string, scopes: readonly string[] = MCP_OAUTH_SCOPES) {
  return approveMcpAuthorization({ userId: users[userKey]!, recentAuthentication: true, origin: ORIGIN }, { request: params, organisationId, scopes: [...scopes] });
}

function codeFrom(redirectTo: string) {
  const url = new URL(redirectTo);
  expect(url.origin + url.pathname).toBe(REDIRECT);
  expect(url.searchParams.get("state")).toBe("state-123");
  expect(url.searchParams.get("iss")).toBe(ORIGIN);
  return url.searchParams.get("code")!;
}

/** The whole flow for a member and an organisation: a registered client and its tokens. */
async function connectAs(userKey: string, organisationId: string, scopes: readonly string[] = MCP_OAUTH_SCOPES) {
  const client = await register();
  const { params, codeVerifier } = await startFlow(client);
  const approved = await consent(userKey, params, organisationId, scopes);
  if (!approved.ok) throw new Error(approved.error);
  const tokens = await exchangeAuthorization(ORIGIN, { metadata, clientInformation: client, authorizationCode: codeFrom(approved.redirectTo), codeVerifier, redirectUri: REDIRECT, resource, fetchFn: routeFetch });
  return { client, tokens };
}

async function mcpClient(accessToken: string) {
  const client = new Client({ name: "yuyu-oauth-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(ENDPOINT), { fetch: routeFetch, requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }));
  return client;
}

async function toolNames(accessToken: string) {
  const client = await mcpClient(accessToken);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name).sort();
  } finally {
    await client.close();
  }
}

const initializeMessage = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } };

async function rawMcp(accessToken: string) {
  return MCP_POST(new Request(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(initializeMessage),
  }));
}

async function tokenPost(params: Record<string, string>, headers: Record<string, string> = {}) {
  return TOKEN_POST(new Request(`${ORIGIN}/api/mcp/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(params).toString(),
  }));
}

function refreshParams(client: OAuthClientInformationFull, tokens: OAuthTokens) {
  return { grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: client.client_id };
}

async function grantFor(accessToken: string) {
  const { hashMcpOAuthValue } = await import("@/lib/mcp/oauth/tokens");
  return prisma.mcpOAuthGrant.findUniqueOrThrow({ where: { accessTokenHash: hashMcpOAuthValue(accessToken) } });
}

async function flushDeferred() {
  const tasks = deferred.tasks.splice(0);
  for (const task of tasks) await task();
}

describe.sequential("MCP OAuth for hosted assistants", () => {
  beforeAll(async () => {
    const [a, b] = await Promise.all([
      prisma.organisation.create({ data: { name: "OAuth A", slug: `oauth-a-${suffix}` } }),
      prisma.organisation.create({ data: { name: "OAuth B", slug: `oauth-b-${suffix}` } }),
    ]);
    orgA = a.id;
    orgB = b.id;
    const guestRole = await prisma.organisationRole.create({ data: { organisationId: orgA, name: "Guest desk", permissions: ["guests.manage"] } });
    for (const [name, role, organisationId, customRoleId] of [
      ["owner", MembershipRole.OWNER, orgA, null],
      ["admin", MembershipRole.ADMIN, orgA, null],
      ["member", MembershipRole.MEMBER, orgA, null],
      ["desk", MembershipRole.MEMBER, orgA, guestRole.id],
      ["outsider", null, null, null],
      ["ownerB", MembershipRole.OWNER, orgB, null],
    ] as const) {
      const user = await prisma.user.create({ data: { email: `oauth-${name}-${suffix}@example.test`, name: `OAuth ${name}`, emailVerified: new Date() } });
      users[name] = user.id;
      if (role && organisationId) await prisma.membership.create({ data: { userId: user.id, organisationId, role, customRoleId } });
    }
    await prisma.membership.create({ data: { userId: users.admin!, organisationId: orgB, role: MembershipRole.MEMBER } });
    const base = { startDateTime: new Date("2030-05-01T09:00:00Z"), endDateTime: new Date("2030-05-01T17:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED };
    const [eventA, eventB] = await Promise.all([
      prisma.event.create({ data: { ...base, organisationId: orgA, title: "OAuth event A", slug: `oauth-a-${suffix}` } }),
      prisma.event.create({ data: { ...base, organisationId: orgB, title: "OAuth event B", slug: `oauth-b-${suffix}` } }),
    ]);
    ids.eventA = eventA.id;
    ids.eventB = eventB.id;
    await prisma.rSVP.create({ data: { eventId: eventA.id, attendeeKey: `oauth-guest-${suffix}@example.test`, guestName: "Grace Guest", guestEmail: `oauth-guest-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } });
    for (const organisationId of [orgA, orgB]) {
      await prisma.organisationMcpSettings.create({ data: { organisationId, enabled: true, toolGroups: ["events", "registrations", "check_ins"] } });
    }
    const prm = await discoverOAuthProtectedResourceMetadata(ENDPOINT, undefined, routeFetch);
    resource = new URL(prm.resource);
    metadata = (await discoverAuthorizationServerMetadata(prm.authorization_servers![0]!, { fetchFn: routeFetch }))!;
  });

  beforeEach(() => {
    deferred.tasks.length = 0;
  });

  afterAll(async () => {
    await prisma.mcpOAuthClient.deleteMany({ where: { clientName: { in: ["Test assistant", "Secret assistant", "Old assistant", "Fresh assistant"] }, grants: { none: { organisation: { slug: { notIn: [`oauth-a-${suffix}`, `oauth-b-${suffix}`] } } } } } });
    if (orgA) await prisma.organisation.delete({ where: { id: orgA } });
    if (orgB) await prisma.organisation.delete({ where: { id: orgB } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await prisma.$disconnect();
  });

  it("publishes discovery documents the SDK accepts, bound to the configured origin", async () => {
    expect(resource.href).toBe(ENDPOINT);
    expect(metadata.issuer).toBe(ORIGIN);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    const root = await PRM_ROOT_GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`));
    await expect(root.json()).resolves.toMatchObject({ resource: ENDPOINT, authorization_servers: [ORIGIN] });
    // The challenge on a missing token points at the metadata (RFC 9728 section 5.1).
    const unauthenticated = await MCP_POST(new Request(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(initializeMessage) }));
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toBe(`Bearer realm="Yuyu MCP", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`);
  });

  it("registers clients with strict redirect URIs and only supported methods", async () => {
    const post = (body: unknown) => REGISTER_POST(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    for (const redirect_uris of [["http://assistant.example/cb"], ["javascript:alert(1)"], ["https://assistant.example/cb#frag"], ["https://user:pw@assistant.example/cb"], ["data:text/html,hi"], []]) {
      const response = await post({ redirect_uris, token_endpoint_auth_method: "none" });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_redirect_uri" });
    }
    for (const body of [
      { redirect_uris: [REDIRECT], token_endpoint_auth_method: "private_key_jwt" },
      { redirect_uris: [REDIRECT], grant_types: ["client_credentials"] },
      { redirect_uris: [REDIRECT], response_types: ["token"] },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_client_metadata" });
    }
    const loopback = await post({ redirect_uris: ["http://127.0.0.1:33418/callback", "cursor://anysphere.cursor-mcp/oauth/callback"], token_endpoint_auth_method: "none", client_name: "\u202eFresh\u0007 assistant", logo_uri: "https://tracker.example/logo.png" });
    expect(loopback.status).toBe(201);
    expect(loopback.headers.get("cache-control")).toBe("no-store");
    const body = await loopback.json() as Record<string, unknown>;
    expect(body).toMatchObject({ token_endpoint_auth_method: "none", client_name: "Fresh assistant", grant_types: ["authorization_code", "refresh_token"] });
    expect(body).not.toHaveProperty("client_secret");
    expect(body).not.toHaveProperty("logo_uri");
    // Without a method the RFC default applies: a secret is issued once and only its digest is stored.
    const confidential = await post({ redirect_uris: [REDIRECT], client_name: "Secret assistant" });
    const secretBody = await confidential.json() as { client_id: string; client_secret: string; token_endpoint_auth_method: string };
    expect(secretBody.token_endpoint_auth_method).toBe("client_secret_basic");
    expect(secretBody.client_secret).toMatch(/^ymcs_[A-Za-z0-9_-]{43}$/);
    const stored = await prisma.mcpOAuthClient.findUniqueOrThrow({ where: { clientId: secretBody.client_id } });
    expect(stored.clientSecretHash).not.toContain(secretBody.client_secret);
    expect(JSON.stringify(stored)).not.toContain(secretBody.client_secret);
  });

  it("runs the full flow: consent for one organisation, PKCE exchange, tools as the member, refresh rotation", async () => {
    const { client, tokens } = await connectAs("owner", orgA);
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token).toMatch(/^ymca_/);
    expect(tokens.refresh_token).toMatch(/^ymcr_/);
    expect(tokens.expires_in).toBeGreaterThan(3000);
    expect(tokens.scope?.split(" ").sort()).toEqual([...MCP_OAUTH_SCOPES].sort());
    // Only digests are stored.
    const grant = await grantFor(tokens.access_token);
    expect(JSON.stringify(grant)).not.toContain(tokens.access_token);
    expect(JSON.stringify(grant)).not.toContain(tokens.refresh_token!);
    expect(grant.organisationId).toBe(orgA);

    const assistant = await mcpClient(tokens.access_token);
    try {
      const tools = (await assistant.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("list_registrations");
      const result = await assistant.callTool({ name: "list_registrations", arguments: { eventId: ids.eventA, include: ["contact"] } }) as { structuredContent?: { data: Array<{ displayName: string; contact?: { email: string | null } }> } };
      expect(result.structuredContent?.data.map((row) => [row.displayName, row.contact?.email])).toEqual([["Grace Guest", `oauth-guest-${suffix}@example.test`]]);
      // Another organisation's event answers as not found.
      const other = await assistant.callTool({ name: "get_event", arguments: { eventId: ids.eventB } }) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(other.isError).toBe(true);
      expect(other.content[0]?.text).toContain("RESOURCE_NOT_FOUND");
    } finally {
      await assistant.close();
    }
    await flushDeferred();
    expect((await grantFor(tokens.access_token)).lastUsedAt).not.toBeNull();

    const refreshed = await refreshAuthorization(ORIGIN, { metadata, clientInformation: client, refreshToken: tokens.refresh_token!, resource, fetchFn: routeFetch });
    expect(refreshed.access_token).not.toBe(tokens.access_token);
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    // The old access token stops at once; the new one works.
    expect((await rawMcp(tokens.access_token)).status).toBe(401);
    expect((await rawMcp(refreshed.access_token)).status).toBe(200);
    // The connection is listed for the member and for the owner's page.
    const own = await listOwnMcpConnections(users.owner!);
    expect(own.map((row) => row.clientName)).toContain("Test assistant");
    const listed = await listOrganisationMcpConnections(orgA);
    expect(listed.some((row) => row.member.email === `oauth-owner-${suffix}@example.test`)).toBe(true);
  });

  it("sends request errors back only to a client the signed-in member has a working grant for", async () => {
    // Someone registers a client and completes a consent with their own account.
    const { client, tokens } = await connectAs("owner", orgA);
    const bad = { response_type: "token", client_id: client.client_id, redirect_uri: REDIRECT, state: "s" };
    const check = await checkAuthorizationRequest(bad, ORIGIN);
    if (check.kind !== "redirect") throw new Error("expected a request error");
    // The account that connected it gets the RFC 6749 redirect; anyone else does not.
    expect(await memberHasLiveMcpGrant(check.clientRecordId, users.owner!)).toBe(true);
    expect(await memberHasLiveMcpGrant(check.clientRecordId, users.member!)).toBe(false);
    expect(await memberHasLiveMcpGrant(check.clientRecordId, users.outsider!)).toBe(false);
    // Declining a bad request as someone else shows the error on Yuyu instead.
    expect(await denyMcpAuthorization(bad, ORIGIN, users.outsider!)).toMatchObject({ ok: false });
    expect(await denyMcpAuthorization(bad, ORIGIN, users.owner!)).toMatchObject({ ok: true, redirectTo: expect.stringContaining("error=unsupported_response_type") });
    // Once the member disconnects it, the grant no longer counts.
    const grant = await grantFor(tokens.access_token);
    expect(await revokeOwnMcpConnection(users.owner!, grant.id)).toEqual({ ok: true });
    expect(await memberHasLiveMcpGrant(check.clientRecordId, users.owner!)).toBe(false);
  });

  it("refuses a registered redirect URI that today's scheme rule does not allow", async () => {
    // A client registered under the older, looser rule (written directly: registration refuses it now).
    const clientId = `ymcc_${randomBytes(32).toString("base64url")}`;
    await prisma.mcpOAuthClient.create({ data: { clientId, tokenEndpointAuthMethod: "none", clientName: "Old client", redirectUris: ["ms-settings:privacy"] } });
    const check = await checkAuthorizationRequest({ response_type: "token", client_id: clientId, redirect_uri: "ms-settings:privacy" }, ORIGIN);
    expect(check.kind).toBe("invalid");
    const post = (body: unknown) => REGISTER_POST(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    const eleven = Array.from({ length: 11 }, (_, n) => `https://a.example/${n}`);
    for (const redirect_uris of [["ms-settings:privacy"], ["myapp://cb"], ["vscode://any.extension/cb"], ["cursor://other.extension/oauth/callback"], eleven, [`https://a.example/${"x".repeat(600)}`]]) {
      const response = await post({ redirect_uris, token_endpoint_auth_method: "none" });
      expect(response.status, JSON.stringify(redirect_uris).slice(0, 60)).toBe(400);
    }
    // VS Code 1.101 to 1.104 registered six URIs, VS Code today four, Cursor its own callback;
    // duplicates count once.
    const vscodeOld = ["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://localhost/", "http://127.0.0.1/", "http://localhost:33418/", "http://127.0.0.1:33418/"];
    const vscodeNow = ["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://127.0.0.1/", "http://127.0.0.1:33418/"];
    for (const redirect_uris of [vscodeOld, vscodeNow, ["http://localhost:8787/callback", "cursor://anysphere.cursor-mcp/oauth/callback"], [...eleven.slice(0, 6), ...eleven.slice(0, 6)]]) {
      const response = await post({ redirect_uris, token_endpoint_auth_method: "none", client_name: "VS Code" });
      expect(response.status, JSON.stringify(redirect_uris).slice(0, 60)).toBe(201);
      const body = await response.json() as { redirect_uris: string[] };
      expect(body.redirect_uris).toEqual([...new Set(redirect_uris)]);
    }
  });

  it("stops refreshing a grant whose client has no return address today's rule allows", async () => {
    const { client, tokens } = await connectAs("owner", orgA);
    const refresh = (refreshToken: string) => tokenPost({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id });
    const first = await refresh(tokens.refresh_token!);
    expect(first.status).toBe(200);
    const rotated = await first.json() as { refresh_token: string };
    // As if registered under the older rule with an editor-wide scheme.
    await prisma.mcpOAuthClient.update({ where: { clientId: client.client_id }, data: { redirectUris: ["vscode://any.extension/cb"] } });
    const refused = await refresh(rotated.refresh_token);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ error: "invalid_grant" });
  });

  it("pauses registration while too many registrations are unused, and tells the operators", async () => {
    const unused = await prisma.mcpOAuthClient.count({ where: { lastUsedAt: null } });
    const fill = Math.max(0, MCP_OAUTH_UNUSED_CLIENT_CEILING - unused);
    const marker = `Ceiling filler ${suffix}`;
    await prisma.mcpOAuthClient.createMany({
      data: Array.from({ length: fill }, () => ({ clientId: `ymcc_${randomBytes(32).toString("base64url")}`, tokenEndpointAuthMethod: "none", clientName: marker, redirectUris: [REDIRECT] })),
    });
    try {
      const response = await REGISTER_POST(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }));
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3600");
      await expect(response.json()).resolves.toEqual({ error: "temporarily_unavailable", error_description: MCP_OAUTH_REGISTRATION_PAUSED });
    } finally {
      await prisma.mcpOAuthClient.deleteMany({ where: { clientName: marker } });
    }
    // Room again: registration works.
    expect((await register()).client_id).toMatch(/^ymcc_/);
  });

  it("refuses PKCE failures and burns the code", async () => {
    const client = await register();
    // No challenge, or a plain one: the error goes back to the assistant.
    const base = { response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, state: "s" };
    for (const params of [base, { ...base, code_challenge: "a".repeat(43), code_challenge_method: "plain" }, { ...base, code_challenge: "short", code_challenge_method: "S256" }]) {
      const check = await checkAuthorizationRequest(params, ORIGIN);
      expect(check.kind).toBe("redirect");
      if (check.kind === "redirect") expect(new URL(check.redirectTo).searchParams.get("error")).toBe("invalid_request");
      // Nobody has a grant for this client: the page shows the error instead of redirecting.
      expect(check.kind === "redirect" && await memberHasLiveMcpGrant(check.clientRecordId, users.owner!)).toBe(false);
    }
    const { params, codeVerifier } = await startFlow(client);
    const approved = await consent("owner", params, orgA);
    if (!approved.ok) throw new Error(approved.error);
    // A consent whose code was never exchanged is not a working grant.
    const afterConsent = await checkAuthorizationRequest(base, ORIGIN);
    expect(afterConsent.kind === "redirect" && await memberHasLiveMcpGrant(afterConsent.clientRecordId, users.owner!)).toBe(false);
    const code = codeFrom(approved.redirectTo);
    const wrong = await tokenPost({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: "x".repeat(64), client_id: client.client_id });
    expect(wrong.status).toBe(400);
    await expect(wrong.json()).resolves.toEqual({ error: "invalid_grant", error_description: "The grant is invalid, expired or revoked." });
    // The right verifier after a wrong one: the code is already used.
    const late = await tokenPost({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: codeVerifier, client_id: client.client_id });
    expect(late.status).toBe(400);
    const missing = await tokenPost({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id });
    await expect(missing.json()).resolves.toMatchObject({ error: "invalid_request" });
  });

  it("never redirects to an unregistered address, and binds the code to the exact redirect URI", async () => {
    const client = await register({ redirect_uris: [REDIRECT, "http://127.0.0.1:33418/callback"] });
    const unknownClient = await checkAuthorizationRequest({ response_type: "code", client_id: "ymcc_" + "a".repeat(43), redirect_uri: REDIRECT }, ORIGIN);
    expect(unknownClient.kind).toBe("invalid");
    for (const redirect_uri of ["https://evil.example/cb", `${REDIRECT}/extra`, `${REDIRECT}?x=1`, "http://127.0.0.1:33418/other", "http://localhost:33418/callback"]) {
      const check = await checkAuthorizationRequest({ response_type: "code", client_id: client.client_id, redirect_uri, code_challenge: "a".repeat(43), code_challenge_method: "S256" }, ORIGIN);
      expect(check.kind).toBe("invalid");
    }
    // A loopback redirect may use another port (RFC 8252 section 7.3).
    const loopback = await startFlow(client, "mcp:use events:read", "http://127.0.0.1:50123/callback");
    expect((await checkAuthorizationRequest(loopback.params, ORIGIN)).kind).toBe("ok");
    // The token request must repeat the redirect URI exactly.
    const { params, codeVerifier } = await startFlow(client);
    const approved = await consent("owner", params, orgA);
    if (!approved.ok) throw new Error(approved.error);
    const mismatch = await tokenPost({ grant_type: "authorization_code", code: codeFrom(approved.redirectTo), redirect_uri: "http://127.0.0.1:33418/callback", code_verifier: codeVerifier, client_id: client.client_id });
    await expect(mismatch.json()).resolves.toMatchObject({ error: "invalid_grant" });
    // A wrong resource indicator is refused at both ends.
    const wrongResource = await checkAuthorizationRequest({ ...params, resource: "https://other.example/api/mcp" }, ORIGIN);
    expect(wrongResource.kind === "redirect" && new URL(wrongResource.redirectTo).searchParams.get("error")).toBe("invalid_target");
    // Declining tells the assistant access_denied and stores nothing.
    const denied = await denyMcpAuthorization(params, ORIGIN, users.owner!);
    expect(denied.ok && new URL(denied.redirectTo).searchParams.get("error")).toBe("access_denied");
  });

  it("revokes the grant when a code is used twice", async () => {
    const client = await register();
    const { params, codeVerifier } = await startFlow(client);
    const approved = await consent("owner", params, orgA);
    if (!approved.ok) throw new Error(approved.error);
    const code = codeFrom(approved.redirectTo);
    const request = { grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: codeVerifier, client_id: client.client_id };
    const first = await tokenPost(request);
    expect(first.status).toBe(200);
    const tokens = await first.json() as OAuthTokens;
    expect((await tokenPost(request)).status).toBe(400);
    expect((await rawMcp(tokens.access_token)).status).toBe(401);
    expect(await prisma.auditEvent.count({ where: { action: "MCP_CONNECTOR_TOKEN_REUSED", actorUserId: users.owner } })).toBeGreaterThan(0);
  });

  it("exchanges a code once under concurrent requests", async () => {
    const client = await register();
    const { params, codeVerifier } = await startFlow(client);
    const approved = await consent("owner", params, orgA);
    if (!approved.ok) throw new Error(approved.error);
    const request = { grant_type: "authorization_code", code: codeFrom(approved.redirectTo), redirect_uri: REDIRECT, code_verifier: codeVerifier, client_id: client.client_id };
    const responses = await Promise.all(Array.from({ length: 5 }, () => tokenPost(request)));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
  });

  it("rotates refresh tokens once under concurrency and revokes the grant when an old one is reused", async () => {
    const { client, tokens } = await connectAs("owner", orgA);
    const responses = await Promise.all(Array.from({ length: 4 }, () => tokenPost(refreshParams(client, tokens))));
    const winners = responses.filter((response) => response.status === 200);
    expect(winners).toHaveLength(1);
    const rotated = await winners[0]!.json() as OAuthTokens;
    // Losers inside the grace window are refused without revoking.
    expect((await rawMcp(rotated.access_token)).status).toBe(200);
    // The token replaced by the latest rotation, after the grace window: theft.
    const grant = await grantFor(rotated.access_token);
    await prisma.mcpOAuthGrant.update({ where: { id: grant.id }, data: { rotatedAt: new Date(Date.now() - 60_000) } });
    const replay = await tokenPost(refreshParams(client, tokens));
    expect(replay.status).toBe(400);
    expect((await rawMcp(rotated.access_token)).status).toBe(401);
    expect((await prisma.mcpOAuthGrant.findUniqueOrThrow({ where: { id: grant.id } })).revokedReason).toBe("reuse");
    // Even the current refresh token no longer works.
    expect((await tokenPost(refreshParams(client, rotated))).status).toBe(400);
  });

  it("detects reuse of an older rotated refresh token through the history", async () => {
    const { client, tokens } = await connectAs("owner", orgA);
    const second = await refreshAuthorization(ORIGIN, { metadata, clientInformation: client, refreshToken: tokens.refresh_token!, resource, fetchFn: routeFetch });
    const third = await refreshAuthorization(ORIGIN, { metadata, clientInformation: client, refreshToken: second.refresh_token!, resource, fetchFn: routeFetch });
    expect(await prisma.mcpOAuthRefreshTokenHistory.count({ where: { grantId: (await grantFor(third.access_token)).id } })).toBe(1);
    expect((await tokenPost(refreshParams(client, tokens))).status).toBe(400);
    expect((await rawMcp(third.access_token)).status).toBe(401);
  });

  it("refuses another client's refresh token and a wider scope, and allows narrowing", async () => {
    const { client, tokens } = await connectAs("owner", orgA);
    const other = await register();
    expect((await tokenPost({ ...refreshParams(client, tokens), client_id: other.client_id })).status).toBe(400);
    const wider = await tokenPost({ ...refreshParams(client, tokens), scope: "mcp:use events:read write:everything" });
    // Unknown scopes are dropped; known ones within the grant pass.
    expect(wider.status).toBe(200);
    const narrowed = await wider.json() as OAuthTokens;
    expect(narrowed.scope).toBe("mcp:use events:read");
    expect(await toolNames(narrowed.access_token)).toEqual(["get_event", "list_events"]);
    const widen = await tokenPost({ ...refreshParams(client, narrowed), scope: "mcp:use events:read registrations:read" });
    await expect(widen.json()).resolves.toMatchObject({ error: "invalid_scope" });
  });

  it("authenticates confidential clients by their registered method", async () => {
    const response = await REGISTER_POST(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Secret assistant", token_endpoint_auth_method: "client_secret_post" }) }));
    const client = await response.json() as OAuthClientInformationFull;
    const { params, codeVerifier } = await startFlow(client);
    const approved = await consent("owner", params, orgA);
    if (!approved.ok) throw new Error(approved.error);
    const request = { grant_type: "authorization_code", code: codeFrom(approved.redirectTo), redirect_uri: REDIRECT, code_verifier: codeVerifier, client_id: client.client_id };
    // No secret, a wrong secret, or the wrong method: invalid_client, and the code survives.
    expect((await tokenPost(request)).status).toBe(401);
    expect((await tokenPost({ ...request, client_secret: "ymcs_" + "b".repeat(43) })).status).toBe(401);
    const basic = await tokenPost(request, { Authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}` });
    expect(basic.status).toBe(401);
    expect((await tokenPost({ ...request, client_secret: client.client_secret! })).status).toBe(200);
  });

  it("acts with the member's current permissions intersected with the granted scopes", async () => {
    // A plain member can only grant what members see: events, series and the programme.
    const member = await connectAs("member", orgA);
    expect(member.tokens.scope).toBe("mcp:use events:read series:read programme:read");
    expect(await toolNames(member.tokens.access_token)).toEqual(["get_event", "get_programme", "list_events", "list_series", "list_series_dates"]);
    // A custom role with "Manage guests on every event" adds the guest tools, not feedback totals.
    const desk = await connectAs("desk", orgA);
    const deskTools = await toolNames(desk.tokens.access_token);
    expect(deskTools).toEqual(expect.arrayContaining(["list_registrations", "list_check_ins", "list_teams"]));
    expect(deskTools).not.toContain("get_feedback_summary");
    // Demoting an admin narrows their assistant at once, without new tokens.
    const admin = await connectAs("admin", orgA);
    expect(await toolNames(admin.tokens.access_token)).toContain("list_registrations");
    await prisma.membership.update({ where: { userId_organisationId: { userId: users.admin!, organisationId: orgA } }, data: { role: MembershipRole.MEMBER } });
    expect(await toolNames(admin.tokens.access_token)).not.toContain("list_registrations");
    await prisma.membership.update({ where: { userId_organisationId: { userId: users.admin!, organisationId: orgA } }, data: { role: MembershipRole.ADMIN } });
    // Archiving the custom role takes the guest tools away too.
    await prisma.organisationRole.updateMany({ where: { organisationId: orgA, name: "Guest desk" }, data: { archivedAt: new Date() } });
    expect(await toolNames(desk.tokens.access_token)).not.toContain("list_registrations");
    await prisma.organisationRole.updateMany({ where: { organisationId: orgA, name: "Guest desk" }, data: { archivedAt: null } });
    // The owner's tool groups still apply.
    await prisma.organisationMcpSettings.update({ where: { organisationId: orgA }, data: { toolGroups: ["events"] } });
    expect(await toolNames(desk.tokens.access_token)).not.toContain("list_registrations");
    await prisma.organisationMcpSettings.update({ where: { organisationId: orgA }, data: { enabled: false } });
    const off = await rawMcp(desk.tokens.access_token);
    expect(off.status).toBe(403);
    await expect(off.json()).resolves.toMatchObject({ error: { data: { code: "MCP_DISABLED" } } });
    await prisma.organisationMcpSettings.update({ where: { organisationId: orgA }, data: { enabled: true, toolGroups: ["events", "registrations", "check_ins"] } });
  });

  it("offers consent only for organisations where the person is a member and MCP is on", async () => {
    const client = await register();
    const { params } = await startFlow(client);
    expect((await loadConnectableOrganisations(users.admin!)).map((org) => org.id).sort()).toEqual([orgA, orgB].sort());
    expect(await loadConnectableOrganisations(users.outsider!)).toEqual([]);
    // Another tenant's organisation, or one with MCP off, is refused the same way.
    expect(await consent("owner", params, orgB)).toEqual({ ok: false, error: CONSENT_REFUSAL });
    expect(await consent("outsider", params, orgA)).toEqual({ ok: false, error: CONSENT_REFUSAL });
    await prisma.organisationMcpSettings.update({ where: { organisationId: orgB }, data: { enabled: false } });
    expect((await loadConnectableOrganisations(users.admin!)).map((org) => org.id)).toEqual([orgA]);
    expect(await consent("ownerB", params, orgB)).toEqual({ ok: false, error: CONSENT_REFUSAL });
    await prisma.organisationMcpSettings.update({ where: { organisationId: orgB }, data: { enabled: true } });
    // A tenant B grant never reads tenant A.
    const b = await connectAs("ownerB", orgB);
    const assistant = await mcpClient(b.tokens.access_token);
    try {
      const result = await assistant.callTool({ name: "list_registrations", arguments: { eventId: ids.eventA } }) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("RESOURCE_NOT_FOUND");
    } finally {
      await assistant.close();
    }
  });

  it("asks for a fresh sign-in, or a second factor when the account has one", async () => {
    const client = await register();
    const { params } = await startFlow(client);
    const stale = await approveMcpAuthorization({ userId: users.owner!, recentAuthentication: false, origin: ORIGIN }, { request: params, organisationId: orgA, scopes: ["mcp:use"] });
    expect(stale).toEqual({ ok: false, error: CONSENT_REAUTH, reauthRequired: true });

    const enrollment = createMfaEnrollment(`oauth-member-${suffix}@example.test`);
    await prisma.user.update({ where: { id: users.member! }, data: { mfaEnabledAt: new Date(), mfaSecretEncrypted: encryptMfaSecret(enrollment.secret, { userId: users.member!, purpose: "seed" }) } });
    try {
      const context = { userId: users.member!, recentAuthentication: true, origin: ORIGIN };
      expect(await approveMcpAuthorization(context, { request: params, organisationId: orgA, scopes: ["mcp:use"] })).toEqual({ ok: false, error: CONSENT_MFA, mfaRequired: true });
      expect(await approveMcpAuthorization(context, { request: params, organisationId: orgA, scopes: ["mcp:use"], code: "000000" })).toMatchObject({ ok: false, mfaRequired: true });
      const otp = OTPAuth.URI.parse(enrollment.uri);
      const approved = await approveMcpAuthorization(context, { request: params, organisationId: orgA, scopes: ["mcp:use"], code: otp.generate() });
      expect(approved.ok).toBe(true);
    } finally {
      await prisma.user.update({ where: { id: users.member! }, data: { mfaEnabledAt: null, mfaSecretEncrypted: null, mfaFailedAttempts: 0, mfaLastFailedAt: null } });
    }
  });

  it("stops a removed member's assistant, and revocation by the member or the owner", async () => {
    // Removed: the membership check refuses at once, and removal revokes the grant so rejoining does not restore it.
    const removed = await connectAs("desk", orgA);
    const desk = await prisma.membership.findUniqueOrThrow({ where: { userId_organisationId: { userId: users.desk!, organisationId: orgA } } });
    await prisma.$transaction(async (tx) => {
      await tx.membership.delete({ where: { id: desk.id } });
      expect(await revokeMcpGrantsForMembership(tx, orgA, users.desk!)).toBeGreaterThan(0);
    });
    expect((await rawMcp(removed.tokens.access_token)).status).toBe(401);
    await prisma.membership.create({ data: { userId: users.desk!, organisationId: orgA, role: MembershipRole.MEMBER, customRoleId: desk.customRoleId } });
    expect((await rawMcp(removed.tokens.access_token)).status).toBe(401);
    expect((await tokenPost(refreshParams(removed.client, removed.tokens))).status).toBe(400);

    // The member disconnects their own assistant; another person cannot.
    const own = await connectAs("member", orgA);
    const ownGrant = await grantFor(own.tokens.access_token);
    expect(await revokeOwnMcpConnection(users.owner!, ownGrant.id)).toEqual({ ok: false, error: CONNECTION_NOT_FOUND });
    expect(await revokeOwnMcpConnection(users.member!, ownGrant.id)).toEqual({ ok: true });
    expect((await rawMcp(own.tokens.access_token)).status).toBe(401);

    // Only the owner disconnects members' assistants, and only in their organisation.
    const target = await connectAs("admin", orgA);
    const targetGrant = await grantFor(target.tokens.access_token);
    expect(await revokeOrganisationMcpConnection({ organisationId: orgA, actorUserId: users.admin! }, targetGrant.id)).toEqual({ ok: false, error: CONNECTION_REFUSAL });
    expect(await revokeOrganisationMcpConnection({ organisationId: orgB, actorUserId: users.ownerB! }, targetGrant.id)).toEqual({ ok: false, error: CONNECTION_NOT_FOUND });
    expect((await rawMcp(target.tokens.access_token)).status).toBe(200);
    expect(await revokeOrganisationMcpConnection({ organisationId: orgA, actorUserId: users.owner! }, targetGrant.id)).toEqual({ ok: true });
    expect((await rawMcp(target.tokens.access_token)).status).toBe(401);
    expect(await prisma.auditEvent.count({ where: { action: "MCP_CONNECTOR_REVOKED_BY_OWNER", targetId: targetGrant.id } })).toBe(1);
  });

  it("ends every assistant on sign out everywhere, and through the revocation endpoint", async () => {
    const connected = await connectAs("owner", orgA);
    await revokeAllSessionsForUser(users.owner!);
    expect((await rawMcp(connected.tokens.access_token)).status).toBe(401);
    expect(await listOwnMcpConnections(users.owner!)).toEqual([]);

    const revocable = await connectAs("owner", orgA);
    const revoke = (token: string, clientId: string) => REVOKE_POST(new Request(`${ORIGIN}/api/mcp/oauth/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, client_id: clientId }).toString() }));
    // Another client's revocation of this token, or an unknown token, changes nothing and reveals nothing.
    const stranger = await register();
    expect((await revoke(revocable.tokens.access_token, stranger.client_id)).status).toBe(200);
    expect((await rawMcp(revocable.tokens.access_token)).status).toBe(200);
    expect((await revoke("ymca_" + "c".repeat(43), revocable.client.client_id)).status).toBe(200);
    expect((await revoke(revocable.tokens.refresh_token!, revocable.client.client_id)).status).toBe(200);
    expect((await rawMcp(revocable.tokens.access_token)).status).toBe(401);
  });

  it("ends every assistant, and lists none, after a password reset", async () => {
    const connected = await connectAs("member", orgA);
    const grant = await grantFor(connected.tokens.access_token);
    const email = `oauth-member-${suffix}@example.test`;
    const resetToken = randomBytes(32).toString("hex");
    await prisma.verificationToken.create({ data: { identifier: `reset:${email}`, token: createHash("sha256").update(resetToken).digest("hex"), expires: new Date(Date.now() + 60_000) } });
    expect(await confirmPasswordReset({ email, token: resetToken, password: "reset-password-123" })).toEqual({ ok: true, data: { reset: true } });
    expect((await rawMcp(connected.tokens.access_token)).status).toBe(401);
    const revoked = await prisma.mcpOAuthGrant.findUniqueOrThrow({ where: { id: grant.id } });
    expect(revoked.revokedAt).not.toBeNull();
    expect(revoked.revokedReason).toBe("signout");
    expect(await listOwnMcpConnections(users.member!)).toEqual([]);
    expect((await listOrganisationMcpConnections(orgA)).some((row) => row.id === grant.id)).toBe(false);
  });

  it("does not list a grant whose sign-in version is no longer the account's", async () => {
    const connected = await connectAs("member", orgA);
    const grant = await grantFor(connected.tokens.access_token);
    expect((await listOwnMcpConnections(users.member!)).some((row) => row.id === grant.id)).toBe(true);
    await prisma.user.update({ where: { id: users.member! }, data: { sessionVersion: { increment: 1 } } });
    expect((await listOwnMcpConnections(users.member!)).some((row) => row.id === grant.id)).toBe(false);
    expect((await listOrganisationMcpConnections(orgA)).some((row) => row.id === grant.id)).toBe(false);
  });

  it("exports the person's own connections without digests, and cleans up unused registrations", async () => {
    const exported = await loadConnectedApps(prisma, { userId: users.owner!, user: { name: null, email: null, emailVerified: null, createdAt: new Date(), mfaEnabledAt: null } });
    expect(exported.length).toBeGreaterThan(0);
    expect(exported.every((row) => row.organisation.name === "OAuth A")).toBe(true);
    expect(JSON.stringify(exported)).not.toMatch(/Hash|ymca_|ymcr_/);
    expect(await loadConnectedApps(prisma, { userId: users.outsider!, user: { name: null, email: null, emailVerified: null, createdAt: new Date(), mfaEnabledAt: null } })).toEqual([]);

    const old = await prisma.mcpOAuthClient.create({ data: { clientId: `ymcc_${"o".repeat(38)}${suffix.slice(0, 5)}`, tokenEndpointAuthMethod: "none", clientName: "Old assistant", redirectUris: [REDIRECT], createdAt: new Date(Date.now() - 2 * 24 * 60 * 60_000) } });
    // Registered four hours ago and never used: past the three-hour window.
    const stale = await prisma.mcpOAuthClient.create({ data: { clientId: `ymcc_${"s".repeat(38)}${suffix.slice(0, 5)}`, tokenEndpointAuthMethod: "none", clientName: "Stale assistant", redirectUris: [REDIRECT], createdAt: new Date(Date.now() - 4 * 60 * 60_000) } });
    const fresh = await register({ client_name: "Fresh assistant" });
    const { tokens } = await connectAs("owner", orgA);
    const inUse = await grantFor(tokens.access_token);
    const now = new Date();
    await purgeMcpOAuthData(now);
    expect(await prisma.mcpOAuthClient.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.mcpOAuthClient.findUnique({ where: { id: stale.id } })).toBeNull();
    expect(await prisma.mcpOAuthClient.findUnique({ where: { clientId: fresh.client_id } })).not.toBeNull();
    expect(await prisma.mcpOAuthGrant.findUnique({ where: { id: inUse.id } })).not.toBeNull();
    // A grant revoked more than 30 days ago goes, and its registration with it once unused.
    await prisma.mcpOAuthGrant.update({ where: { id: inUse.id }, data: { revokedAt: new Date(now.getTime() - 31 * 24 * 60 * 60_000) } });
    await purgeMcpOAuthData(now);
    expect(await prisma.mcpOAuthGrant.findUnique({ where: { id: inUse.id } })).toBeNull();
  });
});
