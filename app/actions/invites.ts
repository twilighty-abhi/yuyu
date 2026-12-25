"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { EventPermission } from "@prisma/client";
import { canAccessEvent } from "@/lib/eventAccess";
import {
  addEventInviteSchema,
  addSeriesInviteSchema,
  removeEventInviteSchema,
  removeSeriesInviteSchema,
} from "@/lib/validators";
import type { ActionResult } from "./org";
import { flattenZodErrors } from "./utils";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { enqueueEventInvite } from "@/lib/outbox";
import { startOutboxWorker } from "@/lib/outboxWorker";
import { z } from "@/lib/zod";
import { listEventInvitesPage, type EventInvitesPage } from "@/lib/eventDashboard/invites";

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

export async function addEventInvite(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }
  if (await isActionRateLimited("invite", session.user.id)) {
    return { ok: false, error: "Too many invite changes. Please try again later." };
  }

  const parsed = addEventInviteSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = flattenZodErrors(parsed.error);
    return {
      ok: false,
      error: fieldErrors.email?.[0] ?? "Invalid input.",
      fieldErrors,
    };
  }

  const { organisationSlug, eventId, email } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  // Organisation OWNER/ADMIN or the exact MANAGE_INVITATIONS grant on this event.
  if (!(await canAccessEvent({ userId: session.user.id, organisationId: org.id, eventId, permission: EventPermission.MANAGE_INVITATIONS }))) {
    return { ok: false, error: "You do not have permission to manage invites." };
  }

  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId: org.id },
  });
  if (!event) return { ok: false, error: "Event not found." };
  if (event.endDateTime <= new Date()) {
    return { ok: false, error: "Invites can’t be sent after an event has ended." };
  }

  try {
    const invite = await prisma.$transaction(async (tx) => {
      const created = await tx.eventInvite.create({
        data: {
          eventId: event.id,
          email: normalizeEmail(email),
        },
      });
      await enqueueEventInvite(tx, {
        to: created.email,
        eventTitle: event.title,
        organisationName: org.name,
        orgSlug: org.slug,
        eventSlug: event.slug,
        eventId: event.id,
        expiresAt: event.endDateTime.toISOString(),
      });
      return created;
    });
    // Covers long-lived dev processes and any deployment where instrumentation
    // did not run yet. The worker is globally deduplicated per Node process.
    startOutboxWorker();
    await recordAuditEvent({ action: "EVENT_INVITE_ADDED", actorUserId: session.user.id, organisationId: org.id, targetType: "EventInvite", targetId: invite.id });
    revalidatePath(`/dashboard/${org.slug}/event/${event.id}`);
    return { ok: true };
  } catch (e: unknown) {
    if (
      typeof e === "object" &&
      e !== null &&
      "code" in e &&
      (e as { code: string }).code === "P2002"
    ) {
      return { ok: false, error: "That email is already invited." };
    }
    console.error("[event invite] creation failed");
    return { ok: false, error: "Could not add invite." };
  }
}

export async function removeEventInvite(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }

  const parsed = removeEventInviteSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, inviteId, eventId } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  if (!(await canAccessEvent({ userId: session.user.id, organisationId: org.id, eventId, permission: EventPermission.MANAGE_INVITATIONS }))) {
    return { ok: false, error: "You do not have permission." };
  }

  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId: org.id },
  });
  if (!event) return { ok: false, error: "Event not found." };

  const invite = await prisma.eventInvite.findFirst({
    where: { id: inviteId, eventId: event.id },
  });
  if (!invite) return { ok: false, error: "Invite not found." };

  await prisma.eventInvite.delete({ where: { id: invite.id } });
  await recordAuditEvent({ action: "EVENT_INVITE_REMOVED", actorUserId: session.user.id, organisationId: org.id, targetType: "EventInvite", targetId: invite.id });
  revalidatePath(`/dashboard/${org.slug}/event/${event.id}`);
  return { ok: true };
}

export async function addSeriesInvite(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }
  if (await isActionRateLimited("invite", session.user.id)) {
    return { ok: false, error: "Too many invite changes. Please try again later." };
  }

  const parsed = addSeriesInviteSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = flattenZodErrors(parsed.error);
    return {
      ok: false,
      error: fieldErrors.email?.[0] ?? "Invalid input.",
      fieldErrors,
    };
  }

  const { organisationSlug, eventSeriesId, email } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  // Organisation OWNER/ADMIN or the exact MANAGE_INVITATIONS grant on this series.
  if (!(await canAccessEvent({ userId: session.user.id, organisationId: org.id, eventSeriesId, permission: EventPermission.MANAGE_INVITATIONS }))) {
    return { ok: false, error: "You do not have permission to manage invites." };
  }

  const series = await prisma.eventSeries.findFirst({
    where: { id: eventSeriesId, organisationId: org.id },
  });
  if (!series) return { ok: false, error: "Series not found." };

  try {
    const invite = await prisma.seriesInvite.create({
      data: {
        eventSeriesId: series.id,
        email: normalizeEmail(email),
      },
    });
    await recordAuditEvent({ action: "SERIES_INVITE_ADDED", actorUserId: session.user.id, organisationId: org.id, targetType: "SeriesInvite", targetId: invite.id });
    revalidatePath(`/dashboard/${org.slug}/series/${series.id}`);
    return { ok: true };
  } catch (e: unknown) {
    if (
      typeof e === "object" &&
      e !== null &&
      "code" in e &&
      (e as { code: string }).code === "P2002"
    ) {
      return { ok: false, error: "That email is already invited." };
    }
    console.error("[series invite] creation failed");
    return { ok: false, error: "Could not add invite." };
  }
}

export async function removeSeriesInvite(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }

  const parsed = removeSeriesInviteSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, inviteId, eventSeriesId } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  if (!(await canAccessEvent({ userId: session.user.id, organisationId: org.id, eventSeriesId, permission: EventPermission.MANAGE_INVITATIONS }))) {
    return { ok: false, error: "You do not have permission." };
  }

  const series = await prisma.eventSeries.findFirst({
    where: { id: eventSeriesId, organisationId: org.id },
  });
  if (!series) return { ok: false, error: "Series not found." };

  const invite = await prisma.seriesInvite.findFirst({
    where: { id: inviteId, eventSeriesId: series.id },
  });
  if (!invite) return { ok: false, error: "Invite not found." };

  await prisma.seriesInvite.delete({ where: { id: invite.id } });
  await recordAuditEvent({ action: "SERIES_INVITE_REMOVED", actorUserId: session.user.id, organisationId: org.id, targetType: "SeriesInvite", targetId: invite.id });
  revalidatePath(`/dashboard/${org.slug}/series/${series.id}`);
  return { ok: true };
}

const invitesPageInputSchema = z
  .object({
    organisationSlug: z.string().trim().min(1).max(200),
    eventId: z.string().trim().min(1).max(128),
    query: z.string().max(200).optional(),
    page: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();

/**
 * One numbered page of an event's invites, optionally searched by email.
 * Read-only: the same access as `addEventInvite` (organisation OWNER/ADMIN or
 * the exact MANAGE_INVITATIONS grant on the event), on the search bucket.
 */
export async function loadInvitesPage(input: unknown): Promise<ActionResult<EventInvitesPage>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  const parsed = invitesPageInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid input." };
  if (await isActionRateLimited("search", session.user.id)) return { ok: false, error: "Too many searches. Try again shortly." };

  const { organisationSlug, eventId, query, page } = parsed.data;
  const org = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true } });
  if (!org) return { ok: false, error: "Organisation not found." };
  if (!(await canAccessEvent({ userId: session.user.id, organisationId: org.id, eventId, permission: EventPermission.MANAGE_INVITATIONS }))) {
    return { ok: false, error: "You do not have permission to manage invites." };
  }
  const event = await prisma.event.findFirst({ where: { id: eventId, organisationId: org.id }, select: { id: true } });
  if (!event) return { ok: false, error: "Event not found." };
  return { ok: true, data: await listEventInvitesPage({ eventId: event.id, organisationId: org.id }, { query: query?.trim() ?? "", page: page ?? 1 }) };
}
