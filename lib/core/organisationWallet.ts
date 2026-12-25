import "server-only";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { hasOrgPermission } from "@/lib/permissionCatalogue";
import type { ActionResult } from "@/app/actions/org";

/*
 * Each organisation turns wallet passes on for itself (docs/WALLET_PASSES.md,
 * docs/DECISIONS.md). Until it does, its tickets, passes and confirmation
 * emails show no wallet buttons, even when the instance holds credentials.
 * Owners and admins change it (`org.settings`).
 */

export const organisationWalletSettingSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(128),
    enabled: z.boolean(),
  })
  .strict();

export async function setOrganisationWalletPasses(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const parsed = organisationWalletSettingSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isActionRateLimited("action", actorUserId)) return { ok: false, error: "Too many updates. Please try again later." };

  const organisation = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug }, select: { id: true } });
  const membership = organisation
    ? await prisma.membership.findUnique({
      where: { userId_organisationId: { userId: actorUserId, organisationId: organisation.id } },
      select: { role: true },
    })
    : null;
  // A stranger learns nothing about whether the organisation exists.
  if (!organisation || !membership) return { ok: false, error: "Organisation not found." };
  if (!hasOrgPermission(membership, "org.settings")) {
    return { ok: false, error: "Only organisation owners and admins can change wallet passes." };
  }

  await prisma.organisation.update({ where: { id: organisation.id }, data: { walletPassesEnabled: parsed.data.enabled } });
  await recordAuditEvent({
    action: "ORGANISATION_WALLET_PASSES_UPDATED",
    actorUserId,
    organisationId: organisation.id,
    targetType: "Organisation",
    targetId: organisation.id,
    metadata: { enabled: parsed.data.enabled },
  });
  return { ok: true };
}
