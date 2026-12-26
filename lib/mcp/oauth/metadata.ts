import { MCP_OAUTH_SCOPES } from "@/lib/mcp/oauth/scopes";

/*
 * Discovery documents for MCP OAuth (docs/MCP.md, "Discovery"). Yuyu is
 * both the protected resource (the MCP endpoint) and its authorization
 * server, at the same origin:
 *
 * - RFC 9728 protected resource metadata at
 *   /.well-known/oauth-protected-resource/api/mcp (and the root fallback);
 * - RFC 8414 authorization server metadata at
 *   /.well-known/oauth-authorization-server, issuer = the instance origin.
 *
 * The origin is the configured NEXT_PUBLIC_BASE_URL, never a request
 * header. Outside production a missing setting falls back to the request's
 * own origin so local development and tests work; production refuses to
 * guess (null), and the routes answer 503.
 */

export const MCP_RESOURCE_PATH = "/api/mcp";
export const MCP_PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/api/mcp";
export const MCP_AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";
export const MCP_AUTHORIZE_PATH = "/oauth/authorize";
export const MCP_TOKEN_PATH = "/api/mcp/oauth/token";
export const MCP_REGISTER_PATH = "/api/mcp/oauth/register";
export const MCP_REVOKE_PATH = "/api/mcp/oauth/revoke";
export const MCP_HELP_PATH = "/help/developers/ai-assistants";

export const MCP_TOKEN_ENDPOINT_AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
export type McpTokenEndpointAuthMethod = (typeof MCP_TOKEN_ENDPOINT_AUTH_METHODS)[number];

/** The instance origin used as OAuth issuer and resource origin, or null when it cannot be known safely. */
export function mcpOAuthOrigin(requestUrl?: string): string | null {
  const configured = process.env.NEXT_PUBLIC_BASE_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // Fall through: an unparsable setting is treated as unset.
    }
  }
  if (process.env.NODE_ENV === "production" || !requestUrl) return null;
  try {
    return new URL(requestUrl).origin;
  } catch {
    return null;
  }
}

/** The resource indicator (RFC 8707) tokens are issued for: this instance's MCP endpoint. */
export function mcpResourceUrl(origin: string): string {
  return `${origin}${MCP_RESOURCE_PATH}`;
}

/**
 * Whether a `resource` parameter names this MCP endpoint. Absent is
 * accepted (older clients do not send it); a trailing slash is tolerated.
 */
export function isMcpResource(value: string | null | undefined, origin: string): boolean {
  if (value === null || value === undefined) return true;
  const expected = mcpResourceUrl(origin);
  return value === expected || value === `${expected}/`;
}

/** RFC 9728 protected resource metadata for the MCP endpoint. */
export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResourceUrl(origin),
    authorization_servers: [origin],
    scopes_supported: [...MCP_OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Yuyu MCP server",
    resource_documentation: `${origin}${MCP_HELP_PATH}`,
  };
}

/** RFC 8414 authorization server metadata. Authorization code with PKCE S256 only. */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}${MCP_AUTHORIZE_PATH}`,
    token_endpoint: `${origin}${MCP_TOKEN_PATH}`,
    registration_endpoint: `${origin}${MCP_REGISTER_PATH}`,
    revocation_endpoint: `${origin}${MCP_REVOKE_PATH}`,
    scopes_supported: [...MCP_OAUTH_SCOPES],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: [...MCP_TOKEN_ENDPOINT_AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...MCP_TOKEN_ENDPOINT_AUTH_METHODS],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${origin}${MCP_HELP_PATH}`,
  };
}

/** The `WWW-Authenticate` challenge that points a client at the metadata (RFC 9728 section 5.1). */
export function mcpBearerChallenge(origin: string | null, extra: Record<string, string> = {}): string {
  const params: Record<string, string> = { realm: "Yuyu MCP", ...(origin ? { resource_metadata: `${origin}${MCP_PROTECTED_RESOURCE_METADATA_PATH}` } : {}), ...extra };
  return `Bearer ${Object.entries(params).map(([key, value]) => `${key}="${value.replace(/["\\]/g, "")}"`).join(", ")}`;
}
