import "server-only";

import { readFile } from "node:fs/promises";
import path from "node:path";

/*
 * The 8.1 agent reference (docs/agents/email-templates.md), served as an MCP
 * resource (docs/MCP.md). It is a repository file, shipped with the
 * standalone server by `outputFileTracingIncludes` in next.config.ts, and
 * read once per process: it only changes with a release.
 *
 * The path is a literal (AGENT_EMAIL_GUIDE_PATH in lib/emailTemplates/
 * agentGuide.ts, checked by tests/unit/mcp-server.test.ts): the build traces
 * a literal path, but a computed one makes it trace the whole project.
 */

const GUIDE_FILE = path.join(process.cwd(), "docs/agents/email-templates.md");

let guide: Promise<string> | null = null;

export function readAgentEmailGuide(): Promise<string> {
  guide ??= readFile(GUIDE_FILE, "utf8").catch((error: unknown) => {
    // Try again on the next read rather than caching a failure.
    guide = null;
    throw error;
  });
  return guide;
}
