import { withApiMonitoring } from "@/lib/apiMonitor";
import { MCP_ROUTE_ID, handleMcpRequest, mcpMethodNotAllowed } from "@/lib/mcp/handler";

/*
 * The organisation MCP server for AI assistants (docs/MCP.md): stateless
 * Streamable HTTP with JSON responses. Only POST carries messages; there
 * are no sessions to resume or close and no server-sent stream to open.
 */

export const POST = withApiMonitoring(MCP_ROUTE_ID, (request: Request) => handleMcpRequest(request));

export function GET() {
  return mcpMethodNotAllowed();
}

export function DELETE() {
  return mcpMethodNotAllowed();
}
