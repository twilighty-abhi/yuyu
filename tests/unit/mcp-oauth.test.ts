import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthMetadataSchema, OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OrgPermission } from "@/lib/permissionCatalogue";
import { BUILT_IN_ROLE_PERMISSIONS, orgPermissionsFor } from "@/lib/permissionCatalogue";
import {
  MCP_ACCESS_TOKEN_TTL_MS,
  MCP_GRANT_MAX_LIFETIME_MS,
  MCP_REFRESH_TOKEN_TTL_MS,
  generateMcpAuthorizationCode,
  generateMcpClientId,
  generateMcpClientSecret,
  generateMcpTokenPair,
  hashMcpOAuthValue,
  isMcpAccessTokenShape,
  isMcpAccessUsable,
  isMcpAuthorizationCodeShape,
  isMcpClientIdShape,
  isMcpClientSecretShape,
  isMcpRefreshTokenShape,
  isMcpRefreshUsable,
  parseMcpAccessToken,
  pkceChallengeFor,
  verifyPkce,
} from "@/lib/mcp/oauth/tokens";
import { MAX_REDIRECT_URIS, buildAuthorizationRedirect, checkRedirectUri, checkRegisteredRedirectUris, matchRegisteredRedirectUri, redirectDestinationLabel, redirectUriMatches } from "@/lib/mcp/oauth/redirectUris";
import {
  MCP_OAUTH_SCOPES,
  effectiveMcpScopes,
  mcpScopesAllowedBy,
  normaliseMcpOAuthScopes,
  parseRequestedMcpScopes,
} from "@/lib/mcp/oauth/scopes";
import { authorizationServerMetadata, isMcpResource, mcpBearerChallenge, mcpOAuthOrigin, protectedResourceMetadata } from "@/lib/mcp/oauth/metadata";
import { presentedClient, readOAuthForm } from "@/lib/mcp/oauth/http";
import { API_PERSONAL_DATA_SCOPES, API_SCOPES, API_WRITE_SCOPES } from "@/lib/api/v1/scopes";
import { MCP_TOOLS, MCP_TOOL_NAMES } from "@/lib/mcp/tools";

/*
 * Pure parts of MCP OAuth (docs/MCP.md, "OAuth for hosted assistants"):
 * bearer value shapes and digests, PKCE, grant state, redirect URI rules,
 * scopes against the permission catalogue, discovery documents (checked
 * with the MCP SDK's own schemas), client authentication parsing, and the
 * migration's shape.
 */

const root = resolve(__dirname, "../..");

describe("MCP OAuth bearer values", () => {
  it("issues 256-bit values with distinct prefixes and stores only digests", () => {
    const code = generateMcpAuthorizationCode();
    const secret = generateMcpClientSecret();
    const pair = generateMcpTokenPair(new Date("2030-01-01T00:00:00Z"), new Date("2031-01-01T00:00:00Z"));
    expect(isMcpClientIdShape(generateMcpClientId())).toBe(true);
    expect(isMcpClientSecretShape(secret.secret)).toBe(true);
    expect(isMcpAuthorizationCodeShape(code.code)).toBe(true);
    expect(isMcpAccessTokenShape(pair.accessToken)).toBe(true);
    expect(isMcpRefreshTokenShape(pair.refreshToken)).toBe(true);
    // No value is accepted as another kind.
    expect(isMcpRefreshTokenShape(pair.accessToken)).toBe(false);
    expect(isMcpAccessTokenShape(pair.refreshToken)).toBe(false);
    expect(isMcpAccessTokenShape(code.code)).toBe(false);
    expect(isMcpAccessTokenShape("yuyu_v1_abc.def")).toBe(false);
    expect(code.codeHash).toBe(createHash("sha256").update(code.code).digest("hex"));
    expect(secret.secretHash).toBe(hashMcpOAuthValue(secret.secret));
    expect(pair.accessTokenHash).not.toContain(pair.accessToken);
    // 32 random bytes each: 43 base64url characters after the prefix.
    expect(pair.accessToken.slice(5)).toHaveLength(43);
    expect(new Set(Array.from({ length: 50 }, () => generateMcpTokenPair(new Date(), new Date(Date.now() + 1e9)).accessToken)).size).toBe(50);
  });

  it("keeps access tokens short-lived and caps every expiry at the grant's end", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const far = new Date(now.getTime() + MCP_GRANT_MAX_LIFETIME_MS);
    const pair = generateMcpTokenPair(now, far);
    expect(pair.accessExpiresAt.getTime() - now.getTime()).toBe(MCP_ACCESS_TOKEN_TTL_MS);
    expect(pair.refreshExpiresAt.getTime() - now.getTime()).toBe(MCP_REFRESH_TOKEN_TTL_MS);
    expect(MCP_ACCESS_TOKEN_TTL_MS).toBeLessThanOrEqual(60 * 60_000);
    const soon = new Date(now.getTime() + 10 * 60_000);
    const capped = generateMcpTokenPair(now, soon);
    expect(capped.accessExpiresAt).toEqual(soon);
    expect(capped.refreshExpiresAt).toEqual(soon);
  });

  it("reads only a well-formed bearer access token", () => {
    const { accessToken } = generateMcpTokenPair(new Date(), new Date(Date.now() + 1e9));
    expect(parseMcpAccessToken(`Bearer ${accessToken}`)).toBe(accessToken);
    expect(parseMcpAccessToken(`bearer\t${accessToken}`)).toBe(accessToken);
    for (const header of [null, accessToken, `Basic ${accessToken}`, `Bearer ${accessToken} extra`, "Bearer yuyu_v1_x.y"]) expect(parseMcpAccessToken(header)).toBeNull();
  });

  it("verifies PKCE S256 only, with RFC 7636 verifier rules", () => {
    const verifier = "a-valid_verifier.with~unreserved-characters-0123456789";
    const challenge = pkceChallengeFor(verifier);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(verifyPkce(verifier, challenge)).toBe(true);
    expect(verifyPkce(`${verifier}x`, challenge)).toBe(false);
    // "plain": the verifier equal to the challenge is not accepted.
    expect(verifyPkce(challenge, challenge)).toBe(false);
    expect(verifyPkce("short", pkceChallengeFor("short"))).toBe(false);
    expect(verifyPkce("x".repeat(129), pkceChallengeFor("x".repeat(129)))).toBe(false);
    expect(verifyPkce("has space in it and is long enough to pass the length", pkceChallengeFor("has space in it and is long enough to pass the length"))).toBe(false);
    expect(verifyPkce(undefined, challenge)).toBe(false);
    expect(verifyPkce(verifier, "not-a-challenge")).toBe(false);
  });

  it("judges grant state by revocation, expiry, the grant's end and the session version", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const later = new Date(now.getTime() + 60_000);
    const grant = { revokedAt: null, endsAt: later, accessExpiresAt: later, refreshExpiresAt: later, sessionVersion: 3 };
    expect(isMcpAccessUsable(grant, 3, now)).toBe(true);
    expect(isMcpRefreshUsable(grant, 3, now)).toBe(true);
    expect(isMcpAccessUsable(grant, 4, now)).toBe(false);
    expect(isMcpRefreshUsable(grant, 4, now)).toBe(false);
    expect(isMcpAccessUsable({ ...grant, revokedAt: now }, 3, now)).toBe(false);
    expect(isMcpAccessUsable({ ...grant, accessExpiresAt: now }, 3, now)).toBe(false);
    expect(isMcpRefreshUsable({ ...grant, accessExpiresAt: now }, 3, now)).toBe(true);
    expect(isMcpRefreshUsable({ ...grant, endsAt: now }, 3, now)).toBe(false);
  });
});

describe("MCP OAuth redirect URIs", () => {
  it("allows https, loopback http and private-use schemes; refuses the rest", () => {
    for (const uri of ["https://claude.ai/api/mcp/auth_callback", "https://chatgpt.com/connector_platform_oauth_redirect", "http://127.0.0.1:33418/callback", "http://localhost:6274/oauth/callback", "http://[::1]:8080/cb", "cursor://anysphere.cursor-mcp/oauth/callback", "cursor://anysphere.cursor-mcp/oauth/callback/user-1", "com.example.app:/oauth2redirect", "io.github.someone.assistant:/cb"]) {
      expect(checkRedirectUri(uri), uri).toEqual({ ok: true });
    }
    for (const uri of ["http://assistant.example/cb", "http://127.0.0.2/cb", "javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x", "file:///etc/passwd", "vbscript:x", "blob:https://a/b", "https://a.example/cb#x", "https://u:p@a.example/cb", "/relative", "https://a.example/c b", "https://a.example\\@b", "x".repeat(2001), "", 42, "intent://x#Intent;end", "chrome-extension://abc/cb"]) {
      expect(checkRedirectUri(uri).ok, String(uri)).toBe(false);
    }
  });

  it("accepts private-use schemes only in reverse-domain form or from the known clients, never an OS or browser handler", () => {
    // Single-word schemes other than the known MCP clients: refused by default, whatever they open.
    for (const uri of ["myapp://cb", "ms-settings:privacy", "shell:startup", "smb://host/share", "ssh://host", "steam://run/1", "zoommtg://x", "itms-services://?action=download", "jar:file:///x!/y", "view-source:https://a.example", "filesystem:https://a.example/x", "x-apple-health://x", "web+x://cb"]) {
      expect(checkRedirectUri(uri).ok, uri).toBe(false);
    }
    // Reverse-domain shape, but the operating system's or the browser's own handlers.
    for (const uri of ["x-apple.systempreferences:com.apple.preference.security", "com.apple.reminders:/x", "android.settings:/x", "com.android.chrome:/x", "chrome.extension:/x", "ms-word.app:/x", "microsoft.windows.camera:/x"]) {
      expect(checkRedirectUri(uri).ok, uri).toBe(false);
    }
    // A label must not be empty.
    expect(checkRedirectUri("com..app:/cb").ok).toBe(false);
  });

  it("accepts a named single-word scheme only for that client's own callback", () => {
    // An editor's scheme reaches every URI handler of the editor and its extensions.
    for (const uri of ["vscode://vscode.github-authentication/did-authenticate", "vscode-insiders://ms-vscode.remote/x", "vscode://any.extension/cb"]) {
      expect(checkRedirectUri(uri).ok, uri).toBe(false);
    }
    // Cursor: only anysphere.cursor-mcp, at /oauth/callback or below.
    for (const uri of ["cursor://anysphere.cursor-retrieval/oauth/callback", "cursor://other.extension/oauth/callback", "cursor://anysphere.cursor-mcp/settings", "cursor://anysphere.cursor-mcp/oauth/callbackx", "cursor://anysphere.cursor-mcp:1/oauth/callback", "cursor://anysphere.cursor-mcp/oauth/callback/../../settings", "cursor:/oauth/callback"]) {
      expect(checkRedirectUri(uri).ok, uri).toBe(false);
    }
  });

  it("caps a new registration's redirect URIs to what real clients send", () => {
    expect(MAX_REDIRECT_URIS).toBe(10);
    // VS Code 1.101 to 1.104, and VS Code today.
    const vscodeOld = ["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://localhost/", "http://127.0.0.1/", "http://localhost:33418/", "http://127.0.0.1:33418/"];
    expect(checkRegisteredRedirectUris(vscodeOld)).toEqual({ ok: true });
    expect(checkRegisteredRedirectUris(["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://127.0.0.1/", "http://127.0.0.1:33418/"])).toEqual({ ok: true });
    expect(checkRegisteredRedirectUris(Array.from({ length: 11 }, (_, n) => `https://a.example/${n}`)).ok).toBe(false);
    expect(checkRegisteredRedirectUris([]).ok).toBe(false);
    expect(checkRegisteredRedirectUris(["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:33418/callback"])).toEqual({ ok: true });
    expect(checkRegisteredRedirectUris([`https://a.example/${"x".repeat(520)}`]).ok).toBe(false);
    expect(checkRegisteredRedirectUris(["a", "b", "c"].map((name) => `https://${name}.example/${"x".repeat(400)}`)).ok).toBe(false);
    expect(checkRegisteredRedirectUris(["https://a.example/cb", "javascript:alert(1)"]).ok).toBe(false);
  });

  it("matches exactly, except a loopback http port", () => {
    expect(redirectUriMatches("https://a.example/cb", "https://a.example/cb")).toBe(true);
    for (const presented of ["https://a.example/cb/", "https://a.example/cb?x=1", "https://A.example/cb", "https://a.example:443/cb", "https://a.example/CB"]) {
      expect(redirectUriMatches("https://a.example/cb", presented), presented).toBe(false);
    }
    expect(redirectUriMatches("http://127.0.0.1:33418/callback", "http://127.0.0.1:50123/callback")).toBe(true);
    expect(redirectUriMatches("http://127.0.0.1/callback", "http://127.0.0.1:50123/callback")).toBe(true);
    expect(redirectUriMatches("http://127.0.0.1:33418/callback", "http://127.0.0.1:50123/other")).toBe(false);
    expect(redirectUriMatches("http://127.0.0.1:33418/callback", "http://localhost:33418/callback")).toBe(false);
    expect(redirectUriMatches("http://127.0.0.1:33418/callback", "http://127.0.0.1:50123/callback#x")).toBe(false);
    expect(matchRegisteredRedirectUri(["https://a.example/cb"], undefined)).toBeNull();
    expect(matchRegisteredRedirectUri(["https://a.example/cb", "http://127.0.0.1/cb"], "http://127.0.0.1:9/cb")).toBe("http://127.0.0.1/cb");
  });

  it("shows only a host or an app scheme, and adds the response to the registered query", () => {
    expect(redirectDestinationLabel("https://claude.ai/api/mcp/auth_callback?x=1")).toBe("claude.ai");
    expect(redirectDestinationLabel("cursor://anysphere.cursor-mcp/oauth/callback")).toBe("cursor:// (an app on your device)");
    const url = new URL(buildAuthorizationRedirect("https://a.example/cb?keep=1", { code: "c", state: "s t", iss: "https://yuyu.test", missing: undefined }));
    expect(Object.fromEntries(url.searchParams)).toEqual({ keep: "1", code: "c", state: "s t", iss: "https://yuyu.test" });
    expect(buildAuthorizationRedirect("cursor://x/cb", { code: "c" })).toBe("cursor://x/cb?code=c");
  });
});

describe("MCP OAuth scopes and permissions", () => {
  it("offers only read scopes the MCP tools use, never write scopes", () => {
    for (const scope of MCP_OAUTH_SCOPES) expect(API_SCOPES as readonly string[]).toContain(scope);
    for (const scope of API_WRITE_SCOPES) expect(MCP_OAUTH_SCOPES as readonly string[]).not.toContain(scope);
    expect(MCP_OAUTH_SCOPES).not.toContain("participants:read");
    // Every part A read tool's scope can be granted; tools that change data and the email template
    // tools (part B) are for API client credentials only until a scope rule names their permission.
    expect(MCP_OAUTH_SCOPES).not.toContain("email_templates:read");
    for (const name of MCP_TOOL_NAMES) {
      const partB = MCP_TOOLS[name].access === "write" || MCP_TOOLS[name].group === "email_templates";
      if (partB) expect(MCP_OAUTH_SCOPES as readonly string[], name).not.toContain(MCP_TOOLS[name].scope);
      else expect(MCP_OAUTH_SCOPES as readonly string[], name).toContain(MCP_TOOLS[name].scope);
    }
  });

  it("parses scope requests, dropping unknown scopes and always keeping mcp:use", () => {
    expect(parseRequestedMcpScopes(undefined)).toEqual([...MCP_OAUTH_SCOPES]);
    expect(parseRequestedMcpScopes("")).toEqual([...MCP_OAUTH_SCOPES]);
    expect(parseRequestedMcpScopes("events:read registrations:write offline_access")).toEqual(["mcp:use", "events:read"]);
    expect(parseRequestedMcpScopes("checkins:read events:read checkins:read")).toEqual(["mcp:use", "events:read", "checkins:read"]);
    expect(parseRequestedMcpScopes("events:read  teams:read")).toBeNull();
    expect(parseRequestedMcpScopes('events:read "x"')).toBeNull();
    expect(normaliseMcpOAuthScopes([])).toEqual(["mcp:use"]);
  });

  it("maps each role to the data it sees in the dashboard", () => {
    expect(mcpScopesAllowedBy(BUILT_IN_ROLE_PERMISSIONS.OWNER)).toEqual([...MCP_OAUTH_SCOPES]);
    expect(mcpScopesAllowedBy(BUILT_IN_ROLE_PERMISSIONS.ADMIN)).toEqual([...MCP_OAUTH_SCOPES]);
    expect(mcpScopesAllowedBy(BUILT_IN_ROLE_PERMISSIONS.MEMBER)).toEqual(["mcp:use", "events:read", "series:read", "programme:read"]);
    const guestDesk = orgPermissionsFor({ role: "MEMBER", organisationId: "o", customRole: { organisationId: "o", permissions: ["guests.manage"], archivedAt: null } });
    expect(mcpScopesAllowedBy(guestDesk)).toEqual(["mcp:use", "events:read", "series:read", "programme:read", "registrations:read", "participants:attendance:read", "participants:contact:read", "participants:answers:read", "teams:read", "checkins:read"]);
    const eventManager = orgPermissionsFor({ role: "MEMBER", organisationId: "o", customRole: { organisationId: "o", permissions: ["events.manage"], archivedAt: null } });
    expect(mcpScopesAllowedBy(eventManager)).toEqual([...MCP_OAUTH_SCOPES]);
    // An archived role, or one from another organisation, adds nothing.
    const archived = orgPermissionsFor({ role: "MEMBER", organisationId: "o", customRole: { organisationId: "o", permissions: ["guests.manage"], archivedAt: new Date() } });
    expect(mcpScopesAllowedBy(archived)).toEqual(["mcp:use", "events:read", "series:read", "programme:read"]);
    const foreign = orgPermissionsFor({ role: "MEMBER", organisationId: "o", customRole: { organisationId: "other", permissions: ["guests.manage"], archivedAt: null } });
    expect(mcpScopesAllowedBy(foreign)).toEqual(["mcp:use", "events:read", "series:read", "programme:read"]);
    expect(mcpScopesAllowedBy(new Set<OrgPermission>())).toEqual([]);
  });

  it("intersects granted scopes with current permissions, and grants nothing without mcp:use", () => {
    const member = BUILT_IN_ROLE_PERMISSIONS.MEMBER;
    expect([...effectiveMcpScopes(["mcp:use", "events:read", "registrations:read"], member)]).toEqual(["mcp:use", "events:read"]);
    expect([...effectiveMcpScopes(["mcp:use", "events:read"], BUILT_IN_ROLE_PERMISSIONS.OWNER)]).toEqual(["mcp:use", "events:read"]);
    expect([...effectiveMcpScopes(["events:read", "registrations:read"], BUILT_IN_ROLE_PERMISSIONS.OWNER)]).toEqual([]);
    expect([...effectiveMcpScopes(["mcp:use", "registrations:write", "participants:read"], BUILT_IN_ROLE_PERMISSIONS.OWNER)]).toEqual(["mcp:use"]);
    expect([...effectiveMcpScopes(MCP_OAUTH_SCOPES, new Set())]).toEqual([]);
  });

  it("marks every personal data scope the API marks", () => {
    const mcpPersonal = MCP_OAUTH_SCOPES.filter((scope) => (API_PERSONAL_DATA_SCOPES as readonly string[]).includes(scope));
    expect(mcpPersonal).toEqual(["programme:read", "registrations:read", "participants:attendance:read", "participants:contact:read", "participants:answers:read", "teams:read", "checkins:read"]);
  });
});

describe("MCP OAuth discovery", () => {
  const previous = { base: process.env.NEXT_PUBLIC_BASE_URL, env: process.env.NODE_ENV };
  afterEach(() => {
    if (previous.base === undefined) delete process.env.NEXT_PUBLIC_BASE_URL;
    else process.env.NEXT_PUBLIC_BASE_URL = previous.base;
    vi.unstubAllEnvs();
  });

  it("uses the configured origin, falls back to the request only outside production", () => {
    process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.org/";
    expect(mcpOAuthOrigin("http://attacker.example/x")).toBe("https://events.example.org");
    delete process.env.NEXT_PUBLIC_BASE_URL;
    vi.stubEnv("NODE_ENV", "development");
    expect(mcpOAuthOrigin("http://localhost:3000/api/mcp")).toBe("http://localhost:3000");
    vi.stubEnv("NODE_ENV", "production");
    expect(mcpOAuthOrigin("https://forwarded.example/api/mcp")).toBeNull();
  });

  it("publishes documents the MCP SDK parses, S256 only", () => {
    const resource = OAuthProtectedResourceMetadataSchema.parse(protectedResourceMetadata("https://yuyu.test"));
    expect(resource).toMatchObject({ resource: "https://yuyu.test/api/mcp", authorization_servers: ["https://yuyu.test"], bearer_methods_supported: ["header"] });
    const server = OAuthMetadataSchema.parse(authorizationServerMetadata("https://yuyu.test"));
    expect(server).toMatchObject({
      issuer: "https://yuyu.test",
      authorization_endpoint: "https://yuyu.test/oauth/authorize",
      token_endpoint: "https://yuyu.test/api/mcp/oauth/token",
      registration_endpoint: "https://yuyu.test/api/mcp/oauth/register",
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
    expect(server.grant_types_supported).not.toContain("implicit");
    expect(server.grant_types_supported).not.toContain("client_credentials");
  });

  it("checks the resource indicator and builds the challenge header", () => {
    expect(isMcpResource(undefined, "https://yuyu.test")).toBe(true);
    expect(isMcpResource("https://yuyu.test/api/mcp", "https://yuyu.test")).toBe(true);
    expect(isMcpResource("https://yuyu.test/api/mcp/", "https://yuyu.test")).toBe(true);
    for (const value of ["https://yuyu.test", "https://yuyu.test/api/v1", "https://evil.example/api/mcp", ""]) expect(isMcpResource(value, "https://yuyu.test")).toBe(false);
    expect(mcpBearerChallenge("https://yuyu.test", { error: "invalid_token" })).toBe('Bearer realm="Yuyu MCP", resource_metadata="https://yuyu.test/.well-known/oauth-protected-resource/api/mcp", error="invalid_token"');
    expect(mcpBearerChallenge(null)).toBe('Bearer realm="Yuyu MCP"');
  });
});

describe("MCP OAuth request parsing", () => {
  const form = (body: string, headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" }) => new Request("https://yuyu.test/api/mcp/oauth/token", { method: "POST", body, headers });

  it("reads bounded form bodies once per parameter", async () => {
    expect((await readOAuthForm(form("grant_type=refresh_token&refresh_token=x"))).ok).toBe(true);
    expect((await readOAuthForm(form("a=1&a=2"))).ok).toBe(false);
    expect((await readOAuthForm(form("a=1", { "content-type": "application/json" }))).ok).toBe(false);
    expect((await readOAuthForm(form("a=%00"))).ok).toBe(false);
    const large = await readOAuthForm(form(`a=${"x".repeat(17 * 1024)}`));
    expect(large.ok).toBe(false);
    if (!large.ok) expect(large.response.status).toBe(413);
  });

  it("recognises how the client authenticated, refusing two methods at once", () => {
    const request = (authorization?: string) => new Request("https://yuyu.test/x", { headers: authorization ? { authorization } : {} });
    const basic = `Basic ${Buffer.from("ymcc_id:ymcs_secret").toString("base64")}`;
    expect(presentedClient(request(basic), new URLSearchParams())).toEqual({ ok: true, clientId: "ymcc_id", secret: "ymcs_secret", method: "client_secret_basic" });
    expect(presentedClient(request(basic), new URLSearchParams("client_id=ymcc_id"))).toMatchObject({ ok: true });
    expect(presentedClient(request(basic), new URLSearchParams("client_id=other"))).toEqual({ ok: false });
    expect(presentedClient(request(basic), new URLSearchParams("client_secret=x"))).toEqual({ ok: false });
    expect(presentedClient(request(), new URLSearchParams("client_id=a&client_secret=b"))).toEqual({ ok: true, clientId: "a", secret: "b", method: "client_secret_post" });
    expect(presentedClient(request(), new URLSearchParams("client_id=a"))).toEqual({ ok: true, clientId: "a", secret: null, method: "none" });
    expect(presentedClient(request(), new URLSearchParams())).toEqual({ ok: false });
    expect(presentedClient(request("Bearer x"), new URLSearchParams("client_id=a"))).toEqual({ ok: false });
  });
});

describe("MCP OAuth wiring", () => {
  it("adds four new tables only, cascading with the account and the organisation", () => {
    const sql = readFileSync(resolve(root, "prisma/migrations/20270209110000_mcp_oauth/migration.sql"), "utf8");
    const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    expect(code.match(/CREATE TABLE "(\w+)"/g)).toEqual(['CREATE TABLE "McpOAuthClient"', 'CREATE TABLE "McpOAuthAuthorizationCode"', 'CREATE TABLE "McpOAuthGrant"', 'CREATE TABLE "McpOAuthRefreshTokenHistory"']);
    expect(code).not.toMatch(/ALTER TABLE "(?!McpOAuth)/);
    expect(code).not.toMatch(/DROP |ALTER TYPE|CREATE TYPE|UPDATE "/);
    expect(code).toMatch(/"McpOAuthGrant_userId_fkey" FOREIGN KEY \("userId"\) REFERENCES "User"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/"McpOAuthGrant_organisationId_fkey" FOREIGN KEY \("organisationId"\) REFERENCES "Organisation"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/CREATE UNIQUE INDEX "McpOAuthGrant_accessTokenHash_key"/);
    expect(code).toMatch(/CREATE UNIQUE INDEX "McpOAuthGrant_refreshTokenHash_key"/);
  });

  it("keeps the consent screen out of every cache and off the page CSP's form redirects", () => {
    const proxy = readFileSync(resolve(root, "proxy.ts"), "utf8");
    expect(proxy).toMatch(/\\\/oauth\\\/authorize/);
    const action = readFileSync(resolve(root, "app/actions/mcp-oauth.ts"), "utf8");
    // Consent answers with a URL instead of redirecting (form-action 'self' would block it).
    expect(action).not.toMatch(/redirect\(/);
  });

  it("documents the OAuth endpoints and scopes", () => {
    const doc = readFileSync(resolve(root, "docs/MCP.md"), "utf8");
    for (const text of ["/.well-known/oauth-protected-resource/api/mcp", "/.well-known/oauth-authorization-server", "/api/mcp/oauth/register", "/api/mcp/oauth/token", "/api/mcp/oauth/revoke", "/oauth/authorize", "S256"]) expect(doc).toContain(text);
    for (const scope of MCP_OAUTH_SCOPES) expect(doc).toContain(`\`${scope}\``);
    const help = readFileSync(resolve(root, "content/help/developers/ai-assistants.mdx"), "utf8");
    expect(help).toMatch(/Connected members/);
    const account = readFileSync(resolve(root, "content/help/account/connected-apps.mdx"), "utf8");
    expect(account).toMatch(/\*\*Connected apps\*\*/);
  });
});
