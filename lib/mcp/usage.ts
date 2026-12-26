import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { MCP_RESOURCE_USAGE_KEY, MCP_TOOL_NAMES } from "@/lib/mcp/tools";

/*
 * MCP use per organisation, UTC day and tool (docs/MCP.md): counts only,
 * for the organisation's AI assistants page and the super-admin Adoption
 * page. Nothing about the assistant, the credential or what it read is
 * stored. Rows are deleted after MCP_USAGE_KEEP_DAYS (lib/retention.ts).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long daily counts are kept; the settings page shows up to 30 days. */
export const MCP_USAGE_KEEP_DAYS = 90;

const KNOWN_KEYS = new Set<string>([...MCP_TOOL_NAMES, MCP_RESOURCE_USAGE_KEY]);

/** The UTC calendar day of an instant, as `YYYY-MM-DD`. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Midnight UTC `days` days before the day of `now`. */
export function utcDayStart(now: Date, daysAgo: number): Date {
  return new Date(`${utcDay(new Date(now.getTime() - daysAgo * DAY_MS))}T00:00:00.000Z`);
}

/**
 * Adds one request's calls to today's counts. Unknown keys are ignored, so
 * a caller cannot grow the table with made-up names. One statement: two
 * requests finishing together both count.
 */
export async function recordMcpUsage(organisationId: string, calls: ReadonlyMap<string, number>, at = new Date()): Promise<void> {
  const rows = [...calls].filter(([key, count]) => KNOWN_KEYS.has(key) && Number.isInteger(count) && count > 0);
  if (rows.length === 0) return;
  const day = utcDay(at);
  const values = rows.map(([key, count]) => Prisma.sql`(${organisationId}, ${day}::date, ${key}, ${count})`);
  await prisma.$executeRaw`
    INSERT INTO "McpUsageDay" ("organisationId", "day", "tool", "calls")
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("organisationId", "day", "tool")
    DO UPDATE SET "calls" = "McpUsageDay"."calls" + EXCLUDED."calls"`;
}

export type McpUsageSummary = {
  last7Days: number;
  last30Days: number;
  /** Calls per tool over the last 30 days, most used first. */
  byTool: Array<{ tool: string; calls: number }>;
};

/** Counts for the settings page: today and the days before it. */
export async function loadMcpUsage(organisationId: string, now = new Date()): Promise<McpUsageSummary> {
  const since30 = utcDayStart(now, 29);
  const since7 = utcDayStart(now, 6);
  const [byTool, week] = await Promise.all([
    prisma.mcpUsageDay.groupBy({
      by: ["tool"],
      where: { organisationId, day: { gte: since30 } },
      _sum: { calls: true },
    }),
    prisma.mcpUsageDay.aggregate({ where: { organisationId, day: { gte: since7 } }, _sum: { calls: true } }),
  ]);
  const tools = byTool
    .map((row) => ({ tool: row.tool, calls: row._sum.calls ?? 0 }))
    .filter((row) => row.calls > 0)
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  return {
    last7Days: week._sum.calls ?? 0,
    last30Days: tools.reduce((sum, row) => sum + row.calls, 0),
    byTool: tools,
  };
}

/** Counts for days before this are deleted by the hourly clean-up (lib/retention.ts). */
export function mcpUsageCutoff(now = new Date()): Date {
  return utcDayStart(now, MCP_USAGE_KEEP_DAYS);
}
