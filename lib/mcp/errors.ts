/**
 * A log-safe label for an unexpected error in the MCP server: its class name
 * and, for a database error, Prisma's code (for example
 * "PrismaClientKnownRequestError P2024"). Never the message, which may
 * carry query text or data.
 */
export function describeMcpError(error: unknown): string {
  if (!(error instanceof Error)) return "non-error value";
  const name = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : "Error";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^P\d{4}$/.test(code) ? `${name} ${code}` : name;
}
