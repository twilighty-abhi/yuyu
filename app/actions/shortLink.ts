"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canManageEvents, getMembership } from "@/lib/permissions";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { generateShortCode } from "@/lib/shortLink";

/*
 * Short links (`/aB3x9Kq`) for events and event groups. Created only on
 * request by an organisation OWNER/ADMIN — the same gate as changing the
 * event's public URL slug (updateEventSlug) and as managing an event group,
 * because a short link is another public address for the page. Event
 * collaborators are not allowed, whatever their EventPermission.
 *
 * Events and groups share the one root namespace: a code is never given to a
 * group while an event uses it, or the reverse (lib/shortLinkResolve.ts).
 */

const MAX_ATTEMPTS = 5;

const eventShortLinkSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    eventId: z.string().trim().min(1).max(64),
  })
  .strict();

const groupShortLinkSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(120),
    groupId: z.string().trim().min(1).max(64),
  })
  .strict();

export type ShortLinkResult = { ok: true; code: string } | { ok: false; error: string };

type Kind = "event" | "group";

type Manageable = { kind: Kind; orgId: string; orgSlug: string; userId: string; id: string; shortCode: string | null };

const NOT_FOUND: Record<Kind, string> = { event: "Event not found.", group: "Event group not found." };

async function resolveManageable(kind: Kind, input: unknown): Promise<Manageable | { error: string }> {
  const session = await auth();
  if (!session?.user?.id) return { error: "You must be signed in." };
  if (await isActionRateLimited("action", session.user.id)) return { error: "Too many updates. Please try again later." };

  const parsed = kind === "event" ? eventShortLinkSchema.safeParse(input) : groupShortLinkSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };

  const org = await prisma.organisation.findUnique({
    where: { slug: parsed.data.organisationSlug },
    select: { id: true, slug: true },
  });
  if (!org) return { error: NOT_FOUND[kind] };

  const membership = await getMembership(session.user.id, org.id);
  if (!canManageEvents(membership)) return { error: "Only organisation owners and admins can manage short links." };

  const target =
    "eventId" in parsed.data
      ? await prisma.event.findFirst({ where: { id: parsed.data.eventId, organisationId: org.id }, select: { id: true, shortCode: true } })
      : await prisma.eventGroup.findFirst({ where: { id: parsed.data.groupId, organisationId: org.id }, select: { id: true, shortCode: true } });
  if (!target) return { error: NOT_FOUND[kind] };

  return { kind, orgId: org.id, orgSlug: org.slug, userId: session.user.id, id: target.id, shortCode: target.shortCode };
}

function isUniqueViolation(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "P2002";
}

/** True when the other kind of page already uses this code (the unique index covers only its own table). */
async function usedByOtherKind(kind: Kind, code: string): Promise<boolean> {
  const other =
    kind === "event"
      ? await prisma.eventGroup.findUnique({ where: { shortCode: code }, select: { id: true } })
      : await prisma.event.findUnique({ where: { shortCode: code }, select: { id: true } });
  return other !== null;
}

/**
 * Writes a fresh code, retrying on the (rare) collision with an existing code.
 * `onlyIfUnset` makes the write conditional so concurrent creates cannot
 * overwrite each other; it returns null when another request won the race.
 */
async function writeNewCode(kind: Kind, id: string, organisationId: string, onlyIfUnset: boolean): Promise<string | null | "failed"> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const code = generateShortCode();
    if (await usedByOtherKind(kind, code)) continue;
    const where = { id, organisationId, ...(onlyIfUnset ? { shortCode: null } : {}) };
    try {
      const updated =
        kind === "event"
          ? await prisma.event.updateMany({ where, data: { shortCode: code } })
          : await prisma.eventGroup.updateMany({ where, data: { shortCode: code } });
      return updated.count === 1 ? code : null;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  return "failed";
}

async function currentCode(kind: Kind, id: string, organisationId: string): Promise<string | null> {
  const current =
    kind === "event"
      ? await prisma.event.findFirst({ where: { id, organisationId }, select: { shortCode: true } })
      : await prisma.eventGroup.findFirst({ where: { id, organisationId }, select: { shortCode: true } });
  return current?.shortCode ?? null;
}

function revalidate(target: Manageable) {
  revalidatePath(target.kind === "event" ? `/dashboard/${target.orgSlug}/event/${target.id}` : `/dashboard/${target.orgSlug}/groups/${target.id}`);
}

function audit(target: Manageable, regenerated: boolean) {
  const prefix = target.kind === "event" ? "EVENT" : "EVENT_GROUP";
  return recordAuditEvent({
    action: `${prefix}_SHORT_LINK_${regenerated ? "REGENERATED" : "CREATED"}`,
    actorUserId: target.userId,
    organisationId: target.orgId,
    targetType: target.kind === "event" ? "Event" : "EventGroup",
    targetId: target.id,
  });
}

/** Creates the short link, or returns the existing one (idempotent). */
async function createShortLink(kind: Kind, input: unknown): Promise<ShortLinkResult> {
  const resolved = await resolveManageable(kind, input);
  if ("error" in resolved) return { ok: false, error: resolved.error };
  if (resolved.shortCode) return { ok: true, code: resolved.shortCode };

  try {
    const written = await writeNewCode(kind, resolved.id, resolved.orgId, true);
    if (written === "failed") return { ok: false, error: "Could not create a short link. Please try again." };
    if (written === null) {
      // A concurrent request created it first (or the page vanished).
      const current = await currentCode(kind, resolved.id, resolved.orgId);
      return current ? { ok: true, code: current } : { ok: false, error: NOT_FOUND[kind] };
    }
    await audit(resolved, false);
    revalidate(resolved);
    return { ok: true, code: written };
  } catch {
    console.error("[shortLink] create failed");
    return { ok: false, error: "Could not create a short link. Please try again." };
  }
}

/** Replaces the short link with a new code; the old code stops working. */
async function regenerateShortLink(kind: Kind, input: unknown): Promise<ShortLinkResult> {
  const resolved = await resolveManageable(kind, input);
  if ("error" in resolved) return { ok: false, error: resolved.error };

  try {
    const written = await writeNewCode(kind, resolved.id, resolved.orgId, false);
    if (written === "failed") return { ok: false, error: "Could not create a new short link. Please try again." };
    if (written === null) return { ok: false, error: NOT_FOUND[kind] };
    await audit(resolved, Boolean(resolved.shortCode));
    revalidate(resolved);
    return { ok: true, code: written };
  } catch {
    console.error("[shortLink] regenerate failed");
    return { ok: false, error: "Could not create a new short link. Please try again." };
  }
}

/** Creates the event's short link, or returns the existing one (idempotent). */
export async function createEventShortLink(input: unknown): Promise<ShortLinkResult> {
  return createShortLink("event", input);
}

/** Replaces the event's short link with a new code; the old code stops working. */
export async function regenerateEventShortLink(input: unknown): Promise<ShortLinkResult> {
  return regenerateShortLink("event", input);
}

/** Creates the event group's short link, or returns the existing one (idempotent). */
export async function createEventGroupShortLink(input: unknown): Promise<ShortLinkResult> {
  return createShortLink("group", input);
}

/** Replaces the event group's short link with a new code; the old code stops working. */
export async function regenerateEventGroupShortLink(input: unknown): Promise<ShortLinkResult> {
  return regenerateShortLink("group", input);
}
