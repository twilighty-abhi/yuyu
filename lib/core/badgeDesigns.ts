import "server-only";

import { EventPermission, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { canAccessEvent, canViewEventDashboard } from "@/lib/eventAccess";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { normalizeIdCardPrintSettings } from "@/lib/idCardPrint";
import { BADGE_DESIGN_MAX_BYTES, badgeDesignStoredBytes, saveBadgeDesignSchema } from "@/lib/badgeDesignSchema";
import type { SaveBadgeDesignResult, SharedBadgeDesign } from "@/lib/badgeDesign";

/*
 * Shared badge designs (docs/FEATURES.md, "Badge printing"): one design per
 * event, read by every check-in desk and the door station, saved from the
 * badge designer by anyone who can run the check-in desk (organisation
 * OWNER/ADMIN or the event's `CHECK_IN` grant), the same people who could
 * already design badges in their own browser.
 *
 * Saves are optimistic: the caller names the version its changes were made
 * on, and a save on top of a newer version is refused with that version, so
 * two desks never overwrite each other without the person choosing to.
 * The design holds layout and organiser text only. The audit row records
 * the version and the paper, never the text.
 */

const fail = (error: string): SaveBadgeDesignResult => ({ ok: false, error });

export const BADGE_DESIGN_CONFLICT_MESSAGE = "Someone else saved the shared badge design while you were editing.";

type DesignRow = { version: number; design: Prisma.JsonValue; updatedAt: Date };

function toShared(row: DesignRow, eventTitle: string, organisationName: string): SharedBadgeDesign {
  // Stored designs were normalised when saved; normalising again on the way
  // out keeps a design from an older release within today's rules.
  return {
    version: row.version,
    settings: normalizeIdCardPrintSettings(row.design, eventTitle, organisationName),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The event's shared design, or null when none was saved. Callers must have
 * authorised the event already (the check-in desk page, the unlocked station).
 */
export async function loadSharedBadgeDesign(event: { id: string; title: string }, organisationName: string): Promise<SharedBadgeDesign | null> {
  const row = await prisma.eventBadgeDesign.findUnique({
    where: { eventId: event.id },
    select: { version: true, design: true, updatedAt: true },
  });
  return row ? toShared(row, event.title, organisationName) : null;
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/** Save the designer's settings as the event's shared design. */
export async function saveBadgeDesignForUser(actorUserId: string | null, input: unknown): Promise<SaveBadgeDesignResult> {
  if (!actorUserId) return fail("You must be signed in.");
  const parsed = saveBadgeDesignSchema.safeParse(input);
  if (!parsed.success) return fail("Check the badge design and try again.");
  if (await isActionRateLimited("badgeDesign", actorUserId)) return fail("Too many badge design saves. Try again shortly.");

  const organisation = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug }, select: { id: true, name: true } });
  if (!organisation) return fail("Event not found.");
  const event = await prisma.event.findFirst({ where: { id: parsed.data.eventId, organisationId: organisation.id }, select: { id: true, title: true } });
  if (!event) return fail("Event not found.");
  if (!(await canAccessEvent({ userId: actorUserId, organisationId: organisation.id, eventId: event.id, permission: EventPermission.CHECK_IN }))) {
    if (!(await canViewEventDashboard({ userId: actorUserId, organisationId: organisation.id, eventId: event.id }))) return fail("Event not found.");
    return fail("You do not have permission to change the badge design.");
  }

  const settings = normalizeIdCardPrintSettings(parsed.data.design, event.title, organisation.name);
  // Refuse here what the database's size check would refuse later as a server error.
  if (badgeDesignStoredBytes(settings) > BADGE_DESIGN_MAX_BYTES) return fail("Check the badge design and try again.");
  const design = settings as unknown as Prisma.InputJsonObject;
  const expected = parsed.data.expectedVersion;

  let outcome: { saved: DesignRow } | { conflict: true };
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const [current] = await tx.$queryRaw<Array<{ id: string; version: number }>>`
        SELECT "id", "version" FROM "EventBadgeDesign" WHERE "eventId" = ${event.id} FOR UPDATE`;
      // With nothing saved yet there is nothing to overwrite, whatever the desk last saw.
      if (current && current.version !== expected) return { conflict: true } as const;
      const select = { id: true, version: true, design: true, updatedAt: true } as const;
      const saved = current
        ? await tx.eventBadgeDesign.update({ where: { id: current.id }, data: { design, version: { increment: 1 }, updatedByUserId: actorUserId }, select })
        : await tx.eventBadgeDesign.create({ data: { eventId: event.id, design, version: 1, updatedByUserId: actorUserId }, select });
      await recordAuditEvent({
        action: "BADGE_DESIGN_SAVED",
        actorUserId,
        organisationId: organisation.id,
        targetType: "EventBadgeDesign",
        targetId: saved.id,
        metadata: { eventId: event.id, version: saved.version, template: settings.template, widthMm: settings.widthMm, heightMm: settings.heightMm },
        client: tx,
      });
      return { saved };
    });
  } catch (error) {
    // Two first saves at once: the unique eventId lets one through.
    if (!isUniqueViolation(error)) throw error;
    outcome = { conflict: true };
  }

  if ("conflict" in outcome) {
    const current = await loadSharedBadgeDesign(event, organisation.name);
    return current ? { ok: false, error: BADGE_DESIGN_CONFLICT_MESSAGE, conflict: current } : fail("The badge design could not be saved. Try again.");
  }
  return { ok: true, data: toShared(outcome.saved, event.title, organisation.name) };
}
