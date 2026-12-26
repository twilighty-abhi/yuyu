import "server-only";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { MCP_TOOL_GROUPS, allowedMcpToolGroups, type McpToolGroup } from "@/lib/mcp/tools";
import type { McpSettings } from "@/lib/mcp/settings";

/*
 * Organisation → Settings → AI assistants (MCP) (docs/MCP.md). Owners only
 * (`mcp.manage`). Off by default; when on, the owner picks the tool groups
 * assistants may use. Turning MCP off or removing a group applies to the
 * next MCP request, because /api/mcp reads these settings every time.
 *
 * Widening access (turning MCP on, or adding a group while it is on) needs a
 * fresh sign-in, like API access; narrowing it never does, so an owner can
 * always switch assistants off at once.
 */

export const MCP_SETTINGS_REFUSAL = "Only the organisation owner can change AI assistant settings.";
export const MCP_SETTINGS_REAUTH = "For security, sign in again before giving AI assistants more access.";

export const mcpSettingsInputSchema = z.object({
  enabled: z.boolean(),
  toolGroups: z.array(z.enum(MCP_TOOL_GROUPS)).max(MCP_TOOL_GROUPS.length),
}).strict();

export type McpSettingsInput = z.infer<typeof mcpSettingsInputSchema>;

export type McpSettingsContext = {
  organisationId: string;
  actorUserId: string;
  /** Whether the actor signed in within the sensitive-action window (lib/reauth.ts). */
  recentAuthentication: boolean;
};

export type McpSettingsResult = { ok: true; data: McpSettings } | { ok: false; error: string };

/** Whether a change gives assistants more than they had: MCP turned on, or a group added while on. */
export function widensMcpAccess(before: McpSettings, after: McpSettings): boolean {
  if (!after.enabled) return false;
  if (!before.enabled) return true;
  return after.toolGroups.some((group) => !before.toolGroups.includes(group));
}

export async function updateMcpSettings(ctx: McpSettingsContext, input: unknown): Promise<McpSettingsResult> {
  const parsed = mcpSettingsInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose valid AI assistant settings." };
  // A non-member gets the same refusal as a member without the permission.
  const membership = await getMembership(ctx.actorUserId, ctx.organisationId);
  if (!hasOrgPermission(membership, "mcp.manage")) return { ok: false, error: MCP_SETTINGS_REFUSAL };

  const next: McpSettings = { enabled: parsed.data.enabled, toolGroups: allowedMcpToolGroups(parsed.data.toolGroups) };
  let before: McpSettings = { enabled: false, toolGroups: [] };
  const outcome = await prisma.$transaction(async (tx) => {
    // Serialise changes per organisation so the fresh-sign-in rule is
    // judged against the settings actually being replaced.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Organisation" WHERE "id" = ${ctx.organisationId} FOR UPDATE`;
    if (locked.length === 0) return "missing" as const;
    const row = await tx.organisationMcpSettings.findUnique({ where: { organisationId: ctx.organisationId }, select: { enabled: true, toolGroups: true } });
    before = row ? { enabled: row.enabled, toolGroups: allowedMcpToolGroups(row.toolGroups) } : before;
    if (widensMcpAccess(before, next) && !ctx.recentAuthentication) return "reauth" as const;
    await tx.organisationMcpSettings.upsert({
      where: { organisationId: ctx.organisationId },
      create: { organisationId: ctx.organisationId, enabled: next.enabled, toolGroups: next.toolGroups },
      update: { enabled: next.enabled, toolGroups: next.toolGroups },
    });
    if (before.enabled !== next.enabled || !sameGroups(before.toolGroups, next.toolGroups)) {
      await recordAuditEvent({
        action: "MCP_SETTINGS_UPDATED",
        actorUserId: ctx.actorUserId,
        organisationId: ctx.organisationId,
        targetType: "Organisation",
        targetId: ctx.organisationId,
        metadata: { enabled: next.enabled, toolGroups: next.toolGroups.join(","), wasEnabled: before.enabled },
        client: tx,
      });
    }
    return "saved" as const;
  });
  if (outcome === "missing") return { ok: false, error: "Organisation not found." };
  if (outcome === "reauth") return { ok: false, error: MCP_SETTINGS_REAUTH };
  return { ok: true, data: next };
}

function sameGroups(a: readonly McpToolGroup[], b: readonly McpToolGroup[]) {
  return a.length === b.length && a.every((group) => b.includes(group));
}
