import { authorizationServerMetadataResponse } from "@/lib/mcp/oauth/discovery";

export const dynamic = "force-dynamic";

/** RFC 8414 authorization server metadata for MCP OAuth (docs/MCP.md). */
export function GET(request: Request) {
  return authorizationServerMetadataResponse(request);
}
