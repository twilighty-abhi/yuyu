import { protectedResourceMetadataResponse } from "@/lib/mcp/oauth/discovery";

export const dynamic = "force-dynamic";

/** RFC 9728 protected resource metadata for POST /api/mcp (docs/MCP.md). */
export function GET(request: Request) {
  return protectedResourceMetadataResponse(request);
}
