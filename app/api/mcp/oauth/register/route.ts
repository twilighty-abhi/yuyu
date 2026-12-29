import { withApiMonitoring } from "@/lib/apiMonitor";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { readBoundedJson } from "@/lib/boundedBody";
import { registerMcpOAuthClient } from "@/lib/core/mcpOAuth";
import { MCP_OAUTH_REGISTRATION_MAX_BYTES, oauthError, oauthJson, oauthServerError, oauthTooManyRequests } from "@/lib/mcp/oauth/http";
import { describeMcpError } from "@/lib/mcp/server";

/*
 * Dynamic client registration for AI assistants (RFC 7591, docs/MCP.md).
 * Open to anyone, as the MCP authorization specification expects: a
 * registration grants nothing until a member consents. Rate limited per
 * client address; unused registrations are deleted, and while too many are
 * waiting instance-wide registration answers 503 for a while.
 */

export const POST = withApiMonitoring("POST /api/mcp/oauth/register", async (request: Request) => {
  if (!(await checkRateLimitById("mcpOAuthRegister", getClientIpFromHeaders(request.headers)))) return oauthTooManyRequests();
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return oauthError("invalid_client_metadata", "Send the client metadata as application/json.");
  const body = await readBoundedJson(request, MCP_OAUTH_REGISTRATION_MAX_BYTES);
  if ("tooLarge" in body) return oauthError("invalid_client_metadata", "The client metadata is too large.", 413);
  if ("invalid" in body) return oauthError("invalid_client_metadata", "The client metadata is not valid JSON.");
  try {
    const result = await registerMcpOAuthClient(body.value);
    if (!result.ok) {
      return result.error === "temporarily_unavailable"
        ? oauthError(result.error, result.description, 503, { "Retry-After": "3600" })
        : oauthError(result.error, result.description);
    }
    return oauthJson(result.body, 201);
  } catch (error) {
    console.error(`[mcp-oauth] registration failed: ${describeMcpError(error)}`);
    return oauthServerError();
  }
});
