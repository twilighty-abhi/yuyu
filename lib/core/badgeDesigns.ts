import "server-only";

import { EventPermission, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { canAccessEvent, canViewEventDashboard } from "@/lib/eventAccess";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { badgeBackgroundKey, normalizeIdCardPrintSettings } from "@/lib/idCardPrint";
import { BADGE_DESIGN_MAX_BYTES, badgeDesignStoredBytes, badgeDesignTargetSchema, saveBadgeDesignSchema } from "@/lib/badgeDesignSchema";
import type { SaveBadgeDesignResult, SharedBadgeDesign, UploadBadgeBackgroundResult } from "@/lib/badgeDesign";
import { BADGE_BACKGROUND_DERIVATIVE, createSafeWebpDerivative } from "@/lib/imageValidation";
import { uploadFile } from "@/lib/storage";
import { releaseUploads } from "@/lib/uploadCleanup";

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
 * The design holds layout, organiser text and, optionally, a background
 * image the organisation uploaded (artwork for blank stock, or a photo of a
 * pre-printed card); never guest data. The audit row records the version
 * and the paper, never the text.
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

type DesignTarget = { organisation: { id: string; name: string }; event: { id: string; title: string } };

/**
 * The organisation and event a badge-design change names, when the person
 * may change its design (organisation OWNER/ADMIN or the event's
 * `CHECK_IN` grant). People who cannot see the event get "Event not found".
 */
async function authoriseDesignChange(actorUserId: string, target: { organisationSlug: string; eventId: string }): Promise<DesignTarget | { error: string }> {
  const organisation = await prisma.organisation.findUnique({ where: { slug: target.organisationSlug }, select: { id: true, name: true } });
  if (!organisation) return { error: "Event not found." };
  const event = await prisma.event.findFirst({ where: { id: target.eventId, organisationId: organisation.id }, select: { id: true, title: true } });
  if (!event) return { error: "Event not found." };
  if (!(await canAccessEvent({ userId: actorUserId, organisationId: organisation.id, eventId: event.id, permission: EventPermission.CHECK_IN }))) {
    if (!(await canViewEventDashboard({ userId: actorUserId, organisationId: organisation.id, eventId: event.id }))) return { error: "Event not found." };
    return { error: "You do not have permission to change the badge design." };
  }
  return { organisation, event };
}

/** A background is usable only when this organisation uploaded it as a badge background and the file still exists. */
async function backgroundIsOwned(url: string, organisationId: string) {
  const parsed = badgeBackgroundKey(url);
  if (!parsed || parsed.organisationId !== organisationId) return false;
  return (await prisma.asset.count({ where: { key: parsed.key, organisationId, contentType: "image/webp" } })) === 1;
}

/** The background a stored design refers to, if any. */
function storedBackground(design: Prisma.JsonValue | undefined): string | null {
  if (!design || typeof design !== "object" || Array.isArray(design)) return null;
  const value = (design as Record<string, unknown>).backgroundImageUrl;
  return typeof value === "string" ? value : null;
}

/**
 * Upload a background image for the badge designer: validated, decoded under
 * a pixel limit, stripped of metadata and re-encoded as WebP, stored under the
 * organisation. It is used once a design that names it is saved for all
 * desks; until then the hourly sweep removes it after a day.
 */
export async function uploadBadgeBackgroundForUser(actorUserId: string | null, input: { organisationSlug: unknown; eventId: unknown; file: unknown }): Promise<UploadBadgeBackgroundResult> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const parsed = badgeDesignTargetSchema.safeParse({ organisationSlug: input.organisationSlug, eventId: input.eventId });
  if (!parsed.success) return { ok: false, error: "Event not found." };
  const file = input.file;
  if (!(file instanceof File) || !file.size || file.size > 5 * 1024 * 1024) return { ok: false, error: "Choose a JPEG, PNG, or WebP up to 5 MB." };
  if (await isActionRateLimited("upload", actorUserId)) return { ok: false, error: "Too many uploads. Try again shortly." };
  const target = await authoriseDesignChange(actorUserId, parsed.data);
  if ("error" in target) return { ok: false, error: target.error };

  const image = await createSafeWebpDerivative(file, BADGE_BACKGROUND_DERIVATIVE);
  if ("error" in image) return { ok: false, error: image.error };
  try {
    const key = `organisations/${target.organisation.id}/badge-backgrounds/${crypto.randomUUID()}.webp`;
    await uploadFile({ key, body: image.body, contentType: "image/webp", organisationId: target.organisation.id });
    await recordAuditEvent({
      action: "BADGE_BACKGROUND_UPLOADED",
      actorUserId,
      organisationId: target.organisation.id,
      targetType: "Event",
      targetId: target.event.id,
    });
    // Site-relative, so the design works whatever address the instance is reached on.
    return { ok: true, data: { url: `/api/uploads/${key}` } };
  } catch {
    return { ok: false, error: "Could not upload the background image." };
  }
}

/** Save the designer's settings as the event's shared design. */
export async function saveBadgeDesignForUser(actorUserId: string | null, input: unknown): Promise<SaveBadgeDesignResult> {
  if (!actorUserId) return fail("You must be signed in.");
  const parsed = saveBadgeDesignSchema.safeParse(input);
  if (!parsed.success) return fail("Check the badge design and try again.");
  if (await isActionRateLimited("badgeDesign", actorUserId)) return fail("Too many badge design saves. Try again shortly.");

  const target = await authoriseDesignChange(actorUserId, parsed.data);
  if ("error" in target) return fail(target.error);
  const { organisation, event } = target;

  const settings = normalizeIdCardPrintSettings(parsed.data.design, event.title, organisation.name);
  // Refuse here what the database's size check would refuse later as a server error.
  if (badgeDesignStoredBytes(settings) > BADGE_DESIGN_MAX_BYTES) return fail("Check the badge design and try again.");
  if (settings.backgroundImageUrl && !(await backgroundIsOwned(settings.backgroundImageUrl, organisation.id))) {
    return fail("The background image is no longer available. Upload it again, or remove it.");
  }
  const design = settings as unknown as Prisma.InputJsonObject;
  const expected = parsed.data.expectedVersion;

  let previousBackground: string | null = null;
  let outcome: { saved: DesignRow } | { conflict: true };
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const [current] = await tx.$queryRaw<Array<{ id: string; version: number; design: Prisma.JsonValue }>>`
        SELECT "id", "version", "design" FROM "EventBadgeDesign" WHERE "eventId" = ${event.id} FOR UPDATE`;
      // With nothing saved yet there is nothing to overwrite, whatever the desk last saw.
      if (current && current.version !== expected) return { conflict: true } as const;
      previousBackground = storedBackground(current?.design);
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
        metadata: { eventId: event.id, version: saved.version, template: settings.template, stock: settings.stock, background: Boolean(settings.backgroundImageUrl), widthMm: settings.widthMm, heightMm: settings.heightMm },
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
  // A replaced or removed background is deleted unless something else still uses it.
  if (previousBackground && previousBackground !== settings.backgroundImageUrl) await releaseUploads([previousBackground], [settings.backgroundImageUrl]);
  return { ok: true, data: toShared(outcome.saved, event.title, organisation.name) };
}
