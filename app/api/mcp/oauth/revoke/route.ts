import { withApiMonitoring } from "@/lib/apiMonitor";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { revokeMcpToken } from "@/lib/core/mcpOAuth";
import { oauthError, oauthServerError, oauthTooManyRequests, presentedClient, readOAuthForm } from "@/lib/mcp/oauth/http";
import { describeMcpError } from "@/lib/mcp/server";

/*
 * MCP OAuth token revocation (RFC 7009, docs/MCP.md): an assistant ends its
 * own grant. Unknown tokens get the same empty 200 as revoked ones.
 */

export const POST = withApiMonitoring("POST /api/mcp/oauth/revoke", async (request: Request) => {
  if (!(await checkRateLimitById("mcpOAuthToken", getClientIpFromHeaders(request.headers)))) return oauthTooManyRequests();
  const form = await readOAuthForm(request);
  if (!form.ok) return form.response;
  try {
    const result = await revokeMcpToken(presentedClient(request, form.params), form.params);
    if (!result.ok) {
      if (result.error === "invalid_client") {
        return oauthError("invalid_client", "Client authentication failed.", 401, result.basicChallenge ? { "WWW-Authenticate": 'Basic realm="Yuyu MCP"' } : {});
      }
      return oauthError("invalid_request", "token is required.");
    }
    return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error(`[mcp-oauth] revocation failed: ${describeMcpError(error)}`);
    return oauthServerError();
  }
});
