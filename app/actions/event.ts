"use server";

import { EventStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import {
  canCreateEvents,
  canManageEvents,
  getMembership,
  isUserEmailVerified,
} from "@/lib/permissions";
import { isReservedEventSlug, slugifyTitle, withSlugSuffix } from "@/lib/slug";
import {
  cloneEventSchema,
  deleteEventSchema,
  uploadTargetSchema,
  updateEventSlugSchema,
} from "@/lib/validators";
import type { ActionResult } from "./org";
import { flattenZodErrors } from "./utils";
import { getPublicUrl, uploadFile } from "@/lib/storage";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { createSafeWebpDerivative } from "@/lib/imageValidation";
import { recordAuditEvent } from "@/lib/audit";
import { createEventForUser, publishEventForUser, revalidateEventPaths, updateEventForUser, type PublishEventResult } from "@/lib/core/events";

const MAX_COVER_IMAGE_BYTES = 5 * 1024 * 1024;

async function currentUserId() {
  const session = await auth();
  return session?.user?.id ?? null;
}

export type { PublishEventResult };

export async function uploadEventCoverImage(
  formData: FormData,
): Promise<ActionResult<{ url: string }>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  if (!(await isUserEmailVerified(session.user.id)))
    return {
      ok: false,
      error: "Verify your email before uploading event images.",
    };
  if (await isActionRateLimited("upload", session.user.id)) {
    return { ok: false, error: "Too many uploads. Please try again later." };
  }

  const target = uploadTargetSchema.safeParse({ organisationSlug: formData.get("organisationSlug") ?? "", eventId: "" });
  if (!target.success) return { ok: false, error: "Invalid input.", fieldErrors: flattenZodErrors(target.error) };
  const organisationSlug = target.data.organisationSlug;
  const file = formData.get("file");
  if (!organisationSlug || !(file instanceof File)) {
    return { ok: false, error: "Choose an image to upload." };
  }
  if (file.size === 0 || file.size > MAX_COVER_IMAGE_BYTES) {
    return { ok: false, error: "Cover images must be 5 MB or smaller." };
  }
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };
  const membership = await getMembership(session.user.id, org.id);
  // New events (events.create) and existing ones or event groups (events.manage) take covers.
  if (!canCreateEvents(membership) && !canManageEvents(membership)) {
    return {
      ok: false,
      error: "You do not have permission to upload cover images.",
    };
  }
  try {
    const derivative = await createSafeWebpDerivative(file, {
      width: 2400,
      height: 2400,
      fit: "inside",
    });
    if ("error" in derivative) return { ok: false, error: derivative.error };
    const key = `organisations/${org.id}/event-covers/${crypto.randomUUID()}.webp`;
    await uploadFile({
      key,
      body: derivative.body,
      contentType: "image/webp",
      organisationId: org.id,
    });
    return { ok: true, data: { url: getPublicUrl(key) } };
  } catch {
    console.error("[event] cover image upload failed");
    return { ok: false, error: "Could not upload the cover image." };
  }
}

export async function createEvent(
  input: unknown,
): Promise<ActionResult<{ id: string; slug: string }>> {
  return createEventForUser(await currentUserId(), input);
}

export async function updateEvent(input: unknown): Promise<ActionResult> {
  return updateEventForUser(await currentUserId(), input);
}

export async function deleteEvent(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }
  if (await isActionRateLimited("action", session.user.id))
    return { ok: false, error: "Too many updates. Please try again later." };

  const parsed = deleteEventSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = await getMembership(session.user.id, org.id);
  if (!canManageEvents(membership)) {
    return { ok: false, error: "You do not have permission to delete events." };
  }

  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId: org.id },
  });
  if (!event) return { ok: false, error: "Event not found." };

  const slug = event.slug;
  try {
    // One batch transaction (no interactive timeout: a large event cascades
    // many rows), so the audit record exists exactly when the delete happened.
    await prisma.$transaction([
      prisma.event.delete({ where: { id: event.id } }),
      prisma.auditEvent.create({
        data: { action: "EVENT_DELETED", actorUserId: session.user.id, organisationId: org.id, targetType: "Event", targetId: event.id },
      }),
    ]);
    revalidatePath(`/${org.slug}`);
    revalidatePath(`/${org.slug}/${slug}`);
    revalidatePath(`/dashboard/${org.slug}`);
    return { ok: true };
  } catch {
    console.error("[event] deletion failed");
    return { ok: false, error: "Could not delete event." };
  }
}

export async function updateEventSlug(
  input: unknown,
): Promise<ActionResult<{ slug: string }>> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }
  if (await isActionRateLimited("action", session.user.id))
    return { ok: false, error: "Too many updates. Please try again later." };

  const parsed = updateEventSlugSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId, slug } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
    select: { id: true, slug: true },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = await getMembership(session.user.id, org.id);
  if (!canManageEvents(membership)) {
    return { ok: false, error: "You do not have permission to edit events." };
  }

  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId: org.id },
    select: { id: true, slug: true },
  });
  if (!event) return { ok: false, error: "Event not found." };

  if (event.slug === slug) {
    return { ok: true, data: { slug } };
  }

  const exists = await prisma.event.findUnique({
    where: { organisationId_slug: { organisationId: org.id, slug } },
    select: { id: true },
  });
  if (exists) {
    return {
      ok: false,
      error: "That URL is already taken for this organisation.",
      fieldErrors: { slug: ["Already taken"] },
    };
  }

  try {
    await prisma.event.update({ where: { id: event.id }, data: { slug } });
    await recordAuditEvent({
      action: "EVENT_SLUG_UPDATED",
      actorUserId: session.user.id,
      organisationId: org.id,
      targetType: "Event",
      targetId: event.id,
    });
    // Revalidate both old and new public URLs + dashboard.
    revalidateEventPaths(org.slug, event.slug, event.id);
    revalidateEventPaths(org.slug, slug, event.id);
    return { ok: true, data: { slug } };
  } catch {
    console.error("[event] slug update failed");
    return { ok: false, error: "Could not update event URL." };
  }
}

export async function cloneEvent(
  input: unknown,
): Promise<ActionResult<{ eventId: string }>> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }
  if (!(await isUserEmailVerified(session.user.id))) {
    return { ok: false, error: "Verify your email before creating events." };
  }
  if (await isActionRateLimited("create", session.user.id))
    return {
      ok: false,
      error: "Too many creation attempts. Please try again later.",
    };

  const parsed = cloneEventSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, eventId } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
    select: { id: true, slug: true },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = await getMembership(session.user.id, org.id);
  // A clone is a new event that copies an existing one: events.manage and events.create.
  if (!canManageEvents(membership) || !canCreateEvents(membership)) {
    return { ok: false, error: "You do not have permission to clone events." };
  }

  const source = await prisma.event.findFirst({
    where: { id: eventId, organisationId: org.id },
  });
  if (!source) return { ok: false, error: "Event not found." };

  const newTitle = `${source.title} (copy)`;
  const baseSlug = slugifyTitle(newTitle);
  let slug = baseSlug;
  let attempt = 0;
  while (
    isReservedEventSlug(slug) ||
    await prisma.event.findUnique({
      where: { organisationId_slug: { organisationId: org.id, slug } },
      select: { id: true },
    })
  ) {
    attempt += 1;
    if (attempt > 50) {
      return { ok: false, error: "Could not generate a unique URL slug." };
    }
    slug = withSlugSuffix(baseSlug, attempt);
  }

  try {
    const created = await prisma.event.create({
      data: {
        organisationId: org.id,
        title: newTitle,
        slug,
        description: source.description ?? "",
        coverImageUrl: source.coverImageUrl,
        startDateTime: source.startDateTime,
        endDateTime: source.endDateTime,
        timezone: source.timezone,
        location: source.location ?? "",
        mapLinkUrl: source.mapLinkUrl,
        latitude: source.latitude,
        longitude: source.longitude,
        isOnline: source.isOnline,
        capacity: source.capacity,
        // Clone as draft to prevent accidental double-publishing.
        status: EventStatus.DRAFT,
        privacyType: source.privacyType,
        listedPublicly: source.listedPublicly,
        registrationMode: source.registrationMode,
        teamMinSize: source.teamMinSize,
        teamMaxSize: source.teamMaxSize,
        soloPolicy: source.soloPolicy,
        // Hackathon email switches carry over (lib/hackathonEmails.ts).
        emailEntrantsOnResults: source.emailEntrantsOnResults,
        emailSubmissionReceipts: source.emailSubmissionReceipts,
        // The setting is copied; attendance checks (and their answers) never are.
        attendanceCheckReleaseOnDecline: source.attendanceCheckReleaseOnDecline,
      },
    });

    await recordAuditEvent({
      action: "EVENT_CLONED",
      actorUserId: session.user.id,
      organisationId: org.id,
      targetType: "Event",
      targetId: created.id,
      metadata: { sourceEventId: source.id },
    });

    revalidateEventPaths(org.slug, created.slug, created.id);
    return { ok: true, data: { eventId: created.id } };
  } catch {
    console.error("[event] clone failed");
    return { ok: false, error: "Could not clone event." };
  }
}

export async function publishEvent(input: unknown): Promise<ActionResult<PublishEventResult>> {
  return publishEventForUser(await currentUserId(), input);
}
