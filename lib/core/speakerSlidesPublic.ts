import "server-only";

import { ContentVisibility } from "@prisma/client";
import { prisma } from "@/lib/db";
import { resolvePublicEventAccess } from "@/lib/publicEventAccess";
import { downloadPrivateFile, isPrivateSpeakerSlidesKey } from "@/lib/storage";

/*
 * Public slides downloads (docs/SPEAKER_PORTAL.md): a speaker's slides become
 * a session resource, served from `/api/session-resources/{id}` only once an
 * organiser shows them, on a published session of an event the visitor may
 * see. Null for everything else, so the route answers every refusal alike.
 */

/** The path the session page links to. */
export function sessionResourcePath(resourceId: string): string {
  return `/api/session-resources/${encodeURIComponent(resourceId)}`;
}

export async function loadPublicSessionSlides(resourceId: string): Promise<{ body: Uint8Array; fileName: string } | null> {
  if (typeof resourceId !== "string" || !/^[a-z0-9]{20,40}$/.test(resourceId)) return null;
  const resource = await prisma.eventResource.findFirst({
    where: { id: resourceId, visibility: ContentVisibility.PUBLISHED, speakerId: { not: null }, session: { visibility: ContentVisibility.PUBLISHED } },
    select: {
      assetKey: true,
      fileName: true,
      session: { select: { event: { select: { id: true, organisationId: true, status: true, privacyType: true, page: { select: { isPublished: true } } } } } },
    },
  });
  const event = resource?.session?.event;
  if (!resource?.assetKey || !resource.fileName || !event) return null;
  if (!isPrivateSpeakerSlidesKey(resource.assetKey) || !resource.assetKey.startsWith(`organisations/${event.organisationId}/speaker-slides/`)) return null;
  const access = await resolvePublicEventAccess({ organisationId: event.organisationId, eventId: event.id, status: event.status, privacyType: event.privacyType, websiteReleased: event.page?.isPublished ?? false });
  if (!access.allowed) return null;
  const file = await downloadPrivateFile(resource.assetKey);
  return file ? { body: file.body, fileName: resource.fileName } : null;
}
