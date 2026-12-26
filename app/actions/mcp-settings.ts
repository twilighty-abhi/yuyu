"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { hasRecentAuthentication } from "@/lib/reauth";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { updateMcpSettings, type McpSettingsResult } from "@/lib/core/mcpSettings";

/*
 * Organisation → Settings → AI assistants (MCP) (docs/MCP.md). A thin
 * action over lib/core/mcpSettings.ts: it resolves the organisation from the
 * slug, rate limits and reports whether the sign-in is fresh; the core
 * checks `mcp.manage` (owners), validates, saves and audits.
 */

const inputSchema = z.object({
  organisationSlug: z.string().trim().min(1).max(120),
  enabled: z.unknown(),
  toolGroups: z.unknown(),
}).strict();

export async function updateMcpSettingsAction(input: unknown): Promise<McpSettingsResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose valid AI assistant settings." };
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  const organisation = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug }, select: { id: true, slug: true } });
  if (!organisation) return { ok: false, error: "Organisation not found." };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many changes. Try again shortly." };

  const result = await updateMcpSettings(
    { organisationId: organisation.id, actorUserId: session.user.id, recentAuthentication: await hasRecentAuthentication() },
    { enabled: parsed.data.enabled, toolGroups: parsed.data.toolGroups },
  );
  if (result.ok) {
    revalidatePath(`/dashboard/${organisation.slug}/settings/mcp`);
    revalidatePath(`/dashboard/${organisation.slug}/settings`);
  }
  return result;
}
