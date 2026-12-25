import "server-only";

import { readFile } from "node:fs/promises";
import path from "node:path";
import { AGENT_EMAIL_GUIDE_PATH } from "@/lib/emailTemplates/agentGuide";

/*
 * The 8.1 agent reference (docs/agents/email-templates.md), served as an MCP
 * resource (docs/MCP.md). It is a repository file, shipped with the
 * standalone server by `outputFileTracingIncludes` in next.config.ts, and
 * read once per process: it only changes with a release.
 */

let guide: Promise<string> | null = null;

export function readAgentEmailGuide(): Promise<string> {
  guide ??= readFile(path.join(process.cwd(), AGENT_EMAIL_GUIDE_PATH), "utf8").catch((error: unknown) => {
    // Try again on the next read rather than caching a failure.
    guide = null;
    throw error;
  });
  return guide;
}
