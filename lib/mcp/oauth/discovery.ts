import { authorizationServerMetadata, mcpOAuthOrigin, protectedResourceMetadata } from "@/lib/mcp/oauth/metadata";
import { oauthNotConfigured } from "@/lib/mcp/oauth/http";

/*
 * The discovery routes' answers (app/.well-known/oauth-*). Public JSON,
 * the same for everyone, cacheable for five minutes. Production without a
 * configured public address answers 503 rather than guess its own origin
 * from request headers.
 */

const CACHE = { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } as const;

export function protectedResourceMetadataResponse(request: Request): Response {
  const origin = mcpOAuthOrigin(request.url);
  if (!origin) return oauthNotConfigured();
  return new Response(JSON.stringify(protectedResourceMetadata(origin)), { headers: CACHE });
}

export function authorizationServerMetadataResponse(request: Request): Response {
  const origin = mcpOAuthOrigin(request.url);
  if (!origin) return oauthNotConfigured();
  return new Response(JSON.stringify(authorizationServerMetadata(origin)), { headers: CACHE });
}
