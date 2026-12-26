import { protectedResourceMetadataResponse } from "@/lib/mcp/oauth/discovery";

export const dynamic = "force-dynamic";

/**
 * RFC 9728 protected resource metadata, root form. The MCP endpoint is the
 * only protected resource, so this is the same document as
 * /.well-known/oauth-protected-resource/api/mcp (docs/MCP.md).
 */
export function GET(request: Request) {
  return protectedResourceMetadataResponse(request);
}
