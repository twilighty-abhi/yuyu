import { withApiMonitoring } from "@/lib/apiMonitor";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { exchangeMcpAuthorizationCode, refreshMcpAccessToken, type TokenResult } from "@/lib/core/mcpOAuth";
import { formValue, oauthError, oauthJson, oauthNotConfigured, oauthServerError, oauthTooManyRequests, presentedClient, readOAuthForm } from "@/lib/mcp/oauth/http";
import { mcpOAuthOrigin } from "@/lib/mcp/oauth/metadata";
import { describeMcpError } from "@/lib/mcp/server";

/*
 * The MCP OAuth token endpoint (RFC 6749 section 3.2, docs/MCP.md):
 * `authorization_code` with PKCE S256 and `refresh_token` with rotation.
 * Answers are never cached; errors carry fixed descriptions and never a
 * token, code or secret.
 */

function tokenErrorResponse(result: Extract<TokenResult, { ok: false }>) {
  if (result.error === "invalid_client") {
    return oauthError("invalid_client", result.description, 401, result.basicChallenge ? { "WWW-Authenticate": 'Basic realm="Yuyu MCP"' } : {});
  }
  return oauthError(result.error, result.description);
}

export const POST = withApiMonitoring("POST /api/mcp/oauth/token", async (request: Request) => {
  if (!(await checkRateLimitById("mcpOAuthToken", getClientIpFromHeaders(request.headers)))) return oauthTooManyRequests();
  const origin = mcpOAuthOrigin(request.url);
  if (!origin) return oauthNotConfigured();
  const form = await readOAuthForm(request);
  if (!form.ok) return form.response;
  const client = presentedClient(request, form.params);
  try {
    const grantType = formValue(form.params, "grant_type");
    let result: TokenResult;
    if (grantType === "authorization_code") result = await exchangeMcpAuthorizationCode(client, form.params, origin);
    else if (grantType === "refresh_token") result = await refreshMcpAccessToken(client, form.params, origin);
    else return oauthError(grantType ? "unsupported_grant_type" : "invalid_request", grantType ? "Only authorization_code and refresh_token are supported." : "grant_type is required.");
    if (!result.ok) return tokenErrorResponse(result);
    return oauthJson(result.body);
  } catch (error) {
    console.error(`[mcp-oauth] token request failed: ${describeMcpError(error)}`);
    return oauthServerError();
  }
});
