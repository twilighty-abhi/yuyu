import "server-only";

import { EventPermission } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import type { ActionResult } from "@/app/actions/org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { eventWebsiteContextForUser, eventWebsiteTarget } from "@/lib/core/eventProgramme";
import { NOW_SCREEN_NOTICE_MAX, normaliseNowScreenNotice } from "@/lib/nowScreen";
import { displayPath, generateDisplayToken } from "@/lib/nowScreenToken";
import { canPublishEvents, getMembership } from "@/lib/permissions";

/*
 * Organiser settings for the "Now and next" venue screen (docs/FEATURES.md):
 * the one-line notice (programme managers: owners, admins and
 * `PUBLISH_AND_SCHEDULE`) and the revocable display link (`events.publish`
 * only, never a co-organiser grant, because it shows a programme that isn't
 * public to anyone holding the link). Shared by the Server Actions in app/actions/nowScreen.ts.
 */

export const NOW_SCREEN_AUDIT = {
  noticeSet: "EVENT_NOW_SCREEN_NOTICE_SET",
  displayLinkCreated: "EVENT_DISPLAY_LINK_CREATED",
  displayLinkRevoked: "EVENT_DISPLAY_LINK_REVOKED",
} as const;

export const nowScreenNoticeInput = eventWebsiteTarget.extend({
  // Normalised to one line first, then held to the stored limit.
  notice: z.string().max(NOW_SCREEN_NOTICE_MAX * 4).transform(normaliseNowScreenNotice).pipe(
    z.string().max(NOW_SCREEN_NOTICE_MAX, `Keep the notice to ${NOW_SCREEN_NOTICE_MAX} characters.`),
  ),
}).strict();

const displayLinkInput = eventWebsiteTarget.strict();

function revalidateScreenSettings(orgSlug: string, eventId: string) {
  revalidatePath(`/dashboard/${orgSlug}/event/${eventId}/schedule`);
}

export async function setNowScreenNoticeForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ notice: string }>> {
  const parsed = nowScreenNoticeInput.safeParse(input);
  if (!parsed.success) {
    const message = parsed.error.issues.find((issue) => issue.path[0] === "notice")?.message;
    return { ok: false, error: message && message.startsWith("Keep") ? message : "Invalid notice." };
  }
  const context = await eventWebsiteContextForUser(actorUserId, parsed.data, EventPermission.PUBLISH_AND_SCHEDULE);
  if (!context) return { ok: false, error: "You do not have permission to manage the programme." };
  const notice = parsed.data.notice;
  const previous = await prisma.eventNowScreen.findUnique({ where: { eventId: context.event.id }, select: { notice: true } });
  if ((previous?.notice ?? "") === notice) return { ok: true, data: { notice } };
  await prisma.eventNowScreen.upsert({
    where: { eventId: context.event.id },
    create: { eventId: context.event.id, notice },
    update: { notice },
  });
  await recordAuditEvent({
    action: NOW_SCREEN_AUDIT.noticeSet,
    actorUserId: context.session.user.id,
    organisationId: context.org.id,
    targetType: "Event",
    targetId: context.event.id,
    metadata: { cleared: notice === "", length: notice.length },
  });
  revalidateScreenSettings(context.org.slug, context.event.id);
  return { ok: true, data: { notice } };
}

/** A member of the event's organisation holding `events.publish`, or null. Never a collaborator grant. */
async function displayLinkContext(actorUserId: string | null, input: unknown) {
  const parsed = displayLinkInput.safeParse(input);
  if (!parsed.success || !actorUserId) return null;
  if (await isActionRateLimited("action", actorUserId)) return null;
  const org = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug }, select: { id: true, slug: true } });
  if (!org) return null;
  const membership = await getMembership(actorUserId, org.id);
  if (!canPublishEvents(membership)) return null;
  const event = await prisma.event.findFirst({ where: { id: parsed.data.eventId, organisationId: org.id }, select: { id: true } });
  return event ? { org, event, actorUserId } : null;
}

const NO_LINK_PERMISSION = "You do not have permission to manage display links.";

/**
 * Creates the event's display link, replacing any earlier one (which stops
 * working at once). Returns the site-relative path holding the raw token,
 * shown to the organiser once; only its digest is stored, and the audit
 * entry never contains it.
 */
export async function createDisplayLinkForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ path: string; replaced: boolean }>> {
  const context = await displayLinkContext(actorUserId, input);
  if (!context) return { ok: false, error: NO_LINK_PERMISSION };
  const token = generateDisplayToken();
  const createdAt = new Date();
  const replaced = await prisma.$transaction(async (tx) => {
    const previous = await tx.eventNowScreen.findUnique({ where: { eventId: context.event.id }, select: { displayTokenHash: true } });
    await tx.eventNowScreen.upsert({
      where: { eventId: context.event.id },
      create: { eventId: context.event.id, displayTokenHash: token.hash, displayTokenCreatedAt: createdAt },
      update: { displayTokenHash: token.hash, displayTokenCreatedAt: createdAt },
    });
    await recordAuditEvent({
      client: tx,
      action: NOW_SCREEN_AUDIT.displayLinkCreated,
      actorUserId: context.actorUserId,
      organisationId: context.org.id,
      targetType: "Event",
      targetId: context.event.id,
      metadata: { replaced: previous?.displayTokenHash != null },
    });
    return previous?.displayTokenHash != null;
  });
  revalidateScreenSettings(context.org.slug, context.event.id);
  return { ok: true, data: { path: displayPath(token.raw), replaced } };
}

/** Turns the display link off: every screen using it shows "no longer available" at its next poll. */
export async function revokeDisplayLinkForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  const context = await displayLinkContext(actorUserId, input);
  if (!context) return { ok: false, error: NO_LINK_PERMISSION };
  const result = await prisma.eventNowScreen.updateMany({
    where: { eventId: context.event.id, displayTokenHash: { not: null } },
    data: { displayTokenHash: null, displayTokenCreatedAt: null },
  });
  if (result.count > 0) {
    await recordAuditEvent({
      action: NOW_SCREEN_AUDIT.displayLinkRevoked,
      actorUserId: context.actorUserId,
      organisationId: context.org.id,
      targetType: "Event",
      targetId: context.event.id,
    });
  }
  revalidateScreenSettings(context.org.slug, context.event.id);
  return { ok: true };
}
