import "server-only";

import { EventPermission, EventStatus } from "@prisma/client";
import { z } from "@/lib/zod";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { eventWebsiteContextForUser, revalidateEventWebsitePaths } from "@/lib/core/eventProgramme";
import { SHARE_KIT_BACKGROUNDS } from "@/lib/shareKits";

/*
 * Share kit settings for one event (docs/FEATURES.md, "Share kits"): whether
 * kits are served and which background they use. Like every other event
 * page setting this needs EDIT_DETAILS (organisation owners and admins, and
 * co-organisers with "Edit details"), checked inside the organisation named
 * by the slug, so an organiser of another organisation gets the same refusal
 * as someone with no access at all.
 */

export const shareKitSettingsSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(128),
    eventId: z.string().trim().min(1).max(64),
    enabled: z.boolean(),
    background: z.enum(SHARE_KIT_BACKGROUNDS),
  })
  .strict();

export async function updateShareKitSettingsForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = shareKitSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid share kit settings." };
  const c = await eventWebsiteContextForUser(actorUserId, parsed.data, EventPermission.EDIT_DETAILS);
  if (!c) return { ok: false, error: "You do not have permission to change share kits for this event." };
  const { enabled, background } = parsed.data;
  await prisma.$transaction(async (tx) => {
    await tx.eventPage.upsert({
      where: { eventId: c.event.id },
      // A page row created here follows the event's published status, like
      // every other page setting: publishing and the page release stay one switch.
      create: { eventId: c.event.id, isPublished: c.event.status === EventStatus.PUBLISHED, shareKitsEnabled: enabled, shareKitBackground: background },
      update: { shareKitsEnabled: enabled, shareKitBackground: background },
    });
    await recordAuditEvent({
      action: "EVENT_SHARE_KITS_UPDATED",
      actorUserId: c.session.user.id,
      organisationId: c.org.id,
      targetType: "Event",
      targetId: c.event.id,
      metadata: { enabled, background },
      client: tx,
    });
  });
  revalidateEventWebsitePaths(c.org.slug, c.event);
  return { ok: true };
}
