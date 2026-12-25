import { withApiMonitoring } from "@/lib/apiMonitor";
import { handleMcpRequest, mcpMethodNotAllowed } from "@/lib/mcp/handler";

/*
 * The organisation MCP server for AI assistants (docs/MCP.md): stateless
 * Streamable HTTP with JSON responses. Only POST carries messages; there
 * are no sessions to resume or close and no server-sent stream to open.
 */

export const POST = withApiMonitoring("POST /api/mcp", (request: Request) => handleMcpRequest(request));

export function GET() {
  return mcpMethodNotAllowed();
}

export function DELETE() {
  return mcpMethodNotAllowed();
}
