import "server-only";

import { after } from "next/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { recordApiRouteFailure } from "@/lib/apiMonitor";
import { checkRateLimitById } from "@/lib/rateLimit";
import { authenticateApiCredential, touchApiCredential } from "@/lib/api/v1/credentials";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import { loadMcpSettings, type McpSettings } from "@/lib/mcp/settings";
import { authenticateMcpAccessToken, mcpUserRateLimitKey, touchMcpGrant } from "@/lib/mcp/oauth/authenticate";
import { mcpBearerChallenge, mcpOAuthOrigin } from "@/lib/mcp/oauth/metadata";
import { parseMcpAccessToken } from "@/lib/mcp/oauth/tokens";
import { recordMcpUsage } from "@/lib/mcp/usage";
import { buildMcpServer, describeMcpError } from "@/lib/mcp/server";

/*
 * POST /api/mcp (docs/MCP.md): the Model Context Protocol over Streamable
 * HTTP, stateless and with JSON responses (no sessions, no server-sent
 * stream). In order, before the SDK sees the body:
 *
 * 1. a browser `Origin` other than this instance's is refused (the
 *    transport's DNS-rebinding rule);
 * 2. the bearer value is a machine API credential (lib/api/v1) whose client
 *    holds `mcp:use`, or an OAuth access token (lib/mcp/oauth) of a member
 *    whose current permissions and grant allow `mcp:use`; the organisation
 *    comes from it alone. A refusal points OAuth clients at the protected
 *    resource metadata (RFC 9728) in `WWW-Authenticate`;
 * 3. the per-minute machine API read limit (per API client, shared with
 *    /api/v1, or per member for OAuth; fail-closed without Redis in
 *    production) counts the request;
 * 4. the organisation has MCP turned on;
 * 5. the body is one JSON-RPC message of at most MCP_MAX_BODY_BYTES:
 *    batches are refused, so one request is one counted call.
 *
 * A server holding only the tools this credential may call in this
 * organisation then answers the message.
 */

/** The API monitor's name for the endpoint (app/api/mcp/route.ts). */
export const MCP_ROUTE_ID = "POST /api/mcp";

/** The largest request body accepted: a draft email template (at most 200,000 characters of HTML, JSON-escaped) fits. */
export const MCP_MAX_BODY_BYTES = 1024 * 1024;

export type McpErrorCode = "INVALID_REQUEST" | "INVALID_CREDENTIAL" | "INSUFFICIENT_SCOPE" | "RATE_LIMITED" | "MCP_DISABLED" | "FORBIDDEN_ORIGIN" | "INTERNAL_ERROR";

const MESSAGES: Record<McpErrorCode, string> = {
  INVALID_REQUEST: "The request is invalid.",
  INVALID_CREDENTIAL: "A valid API credential or access token is required.",
  INSUFFICIENT_SCOPE: "The API client does not have the required scope.",
  RATE_LIMITED: "Too many requests. Try again later.",
  MCP_DISABLED: "AI assistants (MCP) are turned off for this organisation.",
  FORBIDDEN_ORIGIN: "Requests from this origin are not accepted.",
  INTERNAL_ERROR: "The request could not be completed.",
};

/** JSON-RPC error codes: -32700 parse error, -32600 invalid request, -32000 to -32099 server errors. */
const JSON_RPC_CODES: Record<McpErrorCode, number> = {
  INVALID_REQUEST: -32600,
  INVALID_CREDENTIAL: -32001,
  INSUFFICIENT_SCOPE: -32003,
  RATE_LIMITED: -32029,
  MCP_DISABLED: -32003,
  FORBIDDEN_ORIGIN: -32003,
  INTERNAL_ERROR: -32603,
};

/** An HTTP-level refusal, in the JSON-RPC error shape with the API's code in `data`. */
export function mcpHttpError(code: McpErrorCode, status: number, options: { retryAfter?: number; jsonRpcCode?: number; challenge?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (status === 401) headers["WWW-Authenticate"] = options.challenge ?? 'Bearer realm="Yuyu MCP"';
  if (code === "INSUFFICIENT_SCOPE") headers["WWW-Authenticate"] = options.challenge ?? 'Bearer realm="Yuyu MCP", error="insufficient_scope", scope="mcp:use"';
  if (options.retryAfter) headers["Retry-After"] = String(options.retryAfter);
  const body = { jsonrpc: "2.0", id: null, error: { code: options.jsonRpcCode ?? JSON_RPC_CODES[code], message: MESSAGES[code], data: { code } } };
  return new Response(JSON.stringify(body), { status, headers });
}

/** Answer for GET and DELETE: this server keeps no sessions and opens no stream. */
export function mcpMethodNotAllowed() {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed." } }), {
    status: 405,
    headers: { Allow: "POST", "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * Whether a request's `Origin` may reach the server. Assistants and their
 * desktop or command-line hosts send none; a browser page on another site
 * does, and is refused. The instance's own origin is accepted.
 */
export function isAllowedMcpOrigin(origin: string | null, requestUrl: string): boolean {
  if (origin === null) return true;
  const canonical = process.env.NEXT_PUBLIC_BASE_URL?.trim();
  if (canonical) {
    try {
      if (new URL(canonical).origin === origin) return true;
    } catch {
      // An unparsable setting allows nothing extra.
    }
  }
  if (process.env.NODE_ENV !== "production") {
    try {
      return new URL(requestUrl).origin === origin;
    } catch {
      return false;
    }
  }
  return false;
}

type BodyResult = { ok: true; value: unknown } | { ok: false; status: number; jsonRpcCode: number };

/** Reads at most `limit` bytes of JSON; larger bodies are refused before parsing. */
export async function readMcpBody(request: Request, limit = MCP_MAX_BODY_BYTES): Promise<BodyResult> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return { ok: false, status: 413, jsonRpcCode: -32600 };
  if (!request.body) return { ok: false, status: 400, jsonRpcCode: -32700 };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, status: 413, jsonRpcCode: -32600 };
    }
    chunks.push(value);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, status: 400, jsonRpcCode: -32700 };
  }
}

type PreparedRequest = {
  organisationId: string;
  /** Set for an API client's credential only: tools that change data run as this client. */
  apiClientId?: string;
  scopes: ReadonlySet<string>;
  toolGroups: McpSettings["toolGroups"];
  body: unknown;
};

/** Who is calling: an API client's credential or a member's OAuth grant, reduced to what the server needs. */
type McpPrincipal = {
  organisationId: string;
  /** The API client of a machine credential; never set for a member's OAuth grant, which gets no tools that change data. */
  apiClientId?: string;
  scopes: ReadonlySet<string>;
  /** The `apiRead` bucket subject: per API client, or per member across their grants. */
  rateLimitKey: string;
  /** Records recent use; best effort, after the response. */
  touch: () => Promise<unknown>;
};

async function authenticateMcpPrincipal(authorization: string | null): Promise<McpPrincipal | null> {
  if (parseMcpAccessToken(authorization)) {
    const grant = await authenticateMcpAccessToken(authorization);
    if (!grant) return null;
    return {
      organisationId: grant.organisationId,
      scopes: grant.scopes,
      rateLimitKey: mcpUserRateLimitKey(grant.userId),
      touch: () => touchMcpGrant(grant.grantId, grant.lastUsedAt),
    };
  }
  const credential = await authenticateApiCredential(authorization);
  if (!credential) return null;
  return {
    organisationId: credential.organisationId,
    apiClientId: credential.apiClientId,
    scopes: credential.scopes,
    rateLimitKey: apiClientRateLimitKey(credential.apiClientId),
    touch: () => touchApiCredential(credential.credentialId, credential.lastUsedAt),
  };
}

/** Steps 1 to 5 above: a refusal, or what the server needs to answer. */
async function prepareMcpRequest(request: Request): Promise<Response | PreparedRequest> {
  if (!isAllowedMcpOrigin(request.headers.get("origin"), request.url)) return mcpHttpError("FORBIDDEN_ORIGIN", 403);

  const origin = mcpOAuthOrigin(request.url);
  const authorization = request.headers.get("authorization");
  const principal = await authenticateMcpPrincipal(authorization);
  if (!principal) {
    // RFC 6750 section 3.1: an error code only when a token was presented.
    return mcpHttpError("INVALID_CREDENTIAL", 401, { challenge: mcpBearerChallenge(origin, authorization ? { error: "invalid_token" } : {}) });
  }
  if (!principal.scopes.has("mcp:use")) {
    return mcpHttpError("INSUFFICIENT_SCOPE", 403, { challenge: mcpBearerChallenge(origin, { error: "insufficient_scope", scope: "mcp:use" }) });
  }

  // The same per-client bucket as /api/v1 reads, so MCP never adds to a client's budget.
  if (!(await checkRateLimitById("apiRead", principal.rateLimitKey))) {
    return mcpHttpError("RATE_LIMITED", 429, { retryAfter: 60 });
  }

  after(async () => {
    try {
      await principal.touch();
    } catch {
      // Usage tracking is best-effort and must never change authentication.
    }
  });

  const settings = await loadMcpSettings(principal.organisationId);
  if (!settings.enabled) return mcpHttpError("MCP_DISABLED", 403);

  const body = await readMcpBody(request);
  if (!body.ok) return mcpHttpError("INVALID_REQUEST", body.status, { jsonRpcCode: body.jsonRpcCode });
  // JSON-RPC batches left the protocol in 2025-06-18; refusing them keeps one request to one call.
  if (Array.isArray(body.value)) return mcpHttpError("INVALID_REQUEST", 400);

  return { organisationId: principal.organisationId, apiClientId: principal.apiClientId, scopes: principal.scopes, toolGroups: settings.toolGroups, body: body.value };
}

export async function handleMcpRequest(request: Request): Promise<Response> {
  let prepared: Response | PreparedRequest;
  try {
    prepared = await prepareMcpRequest(request);
  } catch (error) {
    // For example the database or Redis is down: still a JSON-RPC answer.
    console.error(`[mcp] request could not be authorised: ${describeMcpError(error)}`);
    return mcpHttpError("INTERNAL_ERROR", 500);
  }
  if (prepared instanceof Response) return prepared;

  const uses = new Map<string, number>();
  let failures = 0;
  const server = buildMcpServer({
    organisationId: prepared.organisationId,
    apiClientId: prepared.apiClientId,
    scopes: prepared.scopes,
    toolGroups: prepared.toolGroups,
    onUse: (key) => uses.set(key, (uses.get(key) ?? 0) + 1),
    onFailure: () => {
      failures += 1;
    },
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request, { parsedBody: prepared.body });
    // Tool errors are answered with HTTP 200, so the monitor is told here.
    if (failures > 0) recordApiRouteFailure(MCP_ROUTE_ID, "MCP tool error");
    return withNoStore(response);
  } catch (error) {
    console.error(`[mcp] request failed: ${describeMcpError(error)}`);
    return mcpHttpError("INTERNAL_ERROR", 500);
  } finally {
    // JSON responses are complete once handleRequest resolves.
    await server.close().catch(() => undefined);
    if (uses.size > 0) {
      const organisationId = prepared.organisationId;
      after(async () => {
        try {
          await recordMcpUsage(organisationId, uses);
        } catch {
          console.error("[mcp] usage counts could not be recorded");
        }
      });
    }
  }
}

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
