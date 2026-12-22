import "server-only";

import { RsvpStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { enqueueRsvpStatusNotification } from "@/lib/outbox";
import { canManageRegistrationsFor } from "@/lib/eventAccess";
import { confirmRsvpWithinCapacity } from "@/lib/rsvpCapacity";
import { rsvpTransitionSchema } from "@/lib/validators";
import type { ActionResult } from "@/app/actions/org";
import { flattenZodErrors } from "@/app/actions/utils";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { emitWebhookEvent } from "@/lib/webhooks/emit";

function revalidateRsvpPaths(params: {
  orgSlug: string;
  eventSlug?: string;
  eventId?: string;
  eventInstanceId?: string;
}) {
  const { orgSlug, eventSlug, eventId, eventInstanceId } = params;
  revalidatePath(`/${orgSlug}`);
  revalidatePath(`/dashboard/${orgSlug}`);
  if (eventSlug && eventId) {
    revalidatePath(`/${orgSlug}/${eventSlug}`);
    revalidatePath(`/dashboard/${orgSlug}/event/${eventId}`);
  }
  if (eventInstanceId) {
    revalidatePath(`/${orgSlug}/i/${eventInstanceId}`);
  }
}

async function loadRsvpContext(
  organisationSlug: string,
  userId: string,
  rsvpId: string,
  eventId: string | undefined,
  eventInstanceId: string | undefined,
) {
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
  });
  if (!org) return { error: "Organisation not found." as const };

  // Organisation OWNER/ADMIN, or the exact MANAGE_REGISTRATIONS grant on the event or series.
  if (!(await canManageRegistrationsFor({ userId, organisationId: org.id, eventId, eventInstanceId }))) {
    return { error: "You do not have permission to manage attendees." as const };
  }

  if (eventId) {
    const event = await prisma.event.findFirst({
      where: { id: eventId, organisationId: org.id },
    });
    if (!event) return { error: "Event not found." as const };
    const rsvp = await prisma.rSVP.findFirst({
      where: { id: rsvpId, eventId: event.id },
      include: { user: { select: { email: true, name: true } } },
    });
    if (!rsvp) return { error: "RSVP not found." as const };
    return { org, event, rsvp, instance: null as null };
  }

  if (eventInstanceId) {
    const instance = await prisma.eventInstance.findFirst({
      where: {
        id: eventInstanceId,
        series: { organisationId: org.id },
      },
      include: { series: true },
    });
    if (!instance) return { error: "Instance not found." as const };
    const rsvp = await prisma.rSVP.findFirst({
      where: { id: rsvpId, eventInstanceId: instance.id },
      include: { user: { select: { email: true, name: true } } },
    });
    if (!rsvp) return { error: "RSVP not found." as const };
    return { org, event: null, instance, rsvp };
  }

  return { error: "Event not found." as const };
}

/** Team registrations change status only as a whole team (docs/TEAMS.md). */
const TEAM_MEMBER_TRANSITION_ERROR = "This registration belongs to a team. Approve, reject or promote the whole team from the Teams view.";

function attendeeEmail(rsvp: {
  guestEmail: string | null;
  user: { email: string | null } | null;
}): string | null {
  return rsvp.user?.email?.trim() || rsvp.guestEmail;
}

function attendeeName(rsvp: {
  guestName: string | null;
  user: { name: string | null } | null;
}): string | undefined {
  return rsvp.user?.name?.trim() || rsvp.guestName?.trim() || undefined;
}

export async function approveRsvpForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  if (!actorUserId) {
    return { ok: false, error: "You must be signed in." };
  }
  const session = { user: { id: actorUserId } };
  if (await isActionRateLimited("rsvp", session.user.id)) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = rsvpTransitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, rsvpId, eventId, eventInstanceId } = parsed.data;
  const ctx = await loadRsvpContext(
    organisationSlug,
    session.user.id,
    rsvpId,
    eventId,
    eventInstanceId,
  );
  if ("error" in ctx && ctx.error) return { ok: false, error: ctx.error };
  if (!("rsvp" in ctx)) return { ok: false, error: "Invalid state." };

  const { org, rsvp } = ctx;
  if (rsvp.teamId) return { ok: false, error: TEAM_MEMBER_TRANSITION_ERROR, code: "TEAM_MEMBER" };
  if (rsvp.status !== RsvpStatus.PENDING_APPROVAL) {
    return { ok: false, error: "Only pending requests can be approved." };
  }

  if (ctx.event) {
    const to = attendeeEmail(rsvp);
    const result = await confirmRsvpWithinCapacity({
      rsvpId: rsvp.id,
      eventId: ctx.event.id,
      expectedStatuses: [RsvpStatus.PENDING_APPROVAL],
      requireOpen: true,
      ...(to ? { notification: { to, eventTitle: ctx.event.title, checkInToken: rsvp.checkInToken } } : {}),
    });
    if (result === "closed") {
      return { ok: false, error: "This event is no longer open for approvals." };
    }
    if (result === "full") {
      return {
        ok: false,
        error: "Event is at capacity. Free a spot or promote from waitlist first.",
      };
    }
    if (result !== "confirmed") return { ok: false, error: "This RSVP was changed by another organiser." };
    await recordAuditEvent({ action: "RSVP_APPROVED", actorUserId: session.user.id, organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
    revalidateRsvpPaths({
      orgSlug: org.slug,
      eventSlug: ctx.event.slug,
      eventId: ctx.event.id,
    });
    return { ok: true };
  }

  const instance = ctx.instance!;
  const series = instance.series;
  const to = attendeeEmail(rsvp);
  const result = await confirmRsvpWithinCapacity({
    rsvpId: rsvp.id,
    eventInstanceId: instance.id,
    expectedStatuses: [RsvpStatus.PENDING_APPROVAL],
    requireOpen: true,
    ...(to ? { notification: { to, eventTitle: series.title, checkInToken: rsvp.checkInToken } } : {}),
  });
  if (result === "closed") {
    return { ok: false, error: "This occurrence is no longer open for approvals." };
  }
  if (result === "full") {
    return {
      ok: false,
      error: "This occurrence is at capacity.",
    };
  }
  if (result !== "confirmed") return { ok: false, error: "This RSVP was changed by another organiser." };
  await recordAuditEvent({ action: "RSVP_APPROVED", actorUserId: session.user.id, organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
  revalidateRsvpPaths({
    orgSlug: org.slug,
    eventInstanceId: instance.id,
  });
  return { ok: true };
}

/**
 * Reverses a decline. A REJECTED RSVP goes back through the same locked
 * capacity transaction as an approval (the event or occurrence must still be
 * open): it is CONFIRMED when there is room and otherwise WAITLISTED, so it
 * never oversells and can be promoted later. The attendee gets the approval
 * email or the waitlist email from the outbox. The row is updated in place, so
 * the one-RSVP-per-attendee constraint is untouched.
 */
export async function reacceptRsvpForUser(
  actorUserId: string | null,
  input: unknown,
): Promise<ActionResult<{ status: "CONFIRMED" | "WAITLISTED" }>> {
  if (!actorUserId) {
    return { ok: false, error: "You must be signed in." };
  }
  if (await isActionRateLimited("rsvp", actorUserId)) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = rsvpTransitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, rsvpId, eventId, eventInstanceId } = parsed.data;
  const ctx = await loadRsvpContext(organisationSlug, actorUserId, rsvpId, eventId, eventInstanceId);
  if ("error" in ctx && ctx.error) return { ok: false, error: ctx.error };
  if (!("rsvp" in ctx)) return { ok: false, error: "Invalid state." };

  const { org, rsvp } = ctx;
  // A declined team stays declined as a whole; its members are not re-accepted one by one.
  if (rsvp.teamId) return { ok: false, error: "This registration belongs to a declined team. Team members cannot be re-accepted one by one.", code: "TEAM_MEMBER" };
  if (rsvp.status !== RsvpStatus.REJECTED) {
    return { ok: false, error: "Only declined registrations can be re-accepted." };
  }

  const to = attendeeEmail(rsvp);
  const eventTitle = ctx.event?.title ?? ctx.instance!.series.title;
  const result = await confirmRsvpWithinCapacity({
    rsvpId: rsvp.id,
    ...(ctx.event ? { eventId: ctx.event.id } : { eventInstanceId: ctx.instance!.id }),
    expectedStatuses: [RsvpStatus.REJECTED],
    requireOpen: true,
    whenFull: "waitlist",
    ...(to ? { notification: { to, eventTitle, checkInToken: rsvp.checkInToken } } : {}),
  });
  if (result === "closed") {
    return {
      ok: false,
      error: ctx.event ? "This event is no longer open for approvals." : "This occurrence is no longer open for approvals.",
    };
  }
  if (result !== "confirmed" && result !== "waitlisted") {
    return { ok: false, error: "This RSVP was changed by another organiser." };
  }

  const status = result === "confirmed" ? RsvpStatus.CONFIRMED : RsvpStatus.WAITLISTED;
  await recordAuditEvent({
    action: "RSVP_REACCEPTED",
    actorUserId,
    organisationId: org.id,
    targetType: "RSVP",
    targetId: rsvp.id,
    metadata: { status },
  });
  if (ctx.event) {
    revalidateRsvpPaths({ orgSlug: org.slug, eventSlug: ctx.event.slug, eventId: ctx.event.id });
  } else {
    revalidateRsvpPaths({ orgSlug: org.slug, eventInstanceId: ctx.instance!.id });
  }
  return { ok: true, data: { status } };
}

export async function rejectRsvpForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  if (!actorUserId) {
    return { ok: false, error: "You must be signed in." };
  }
  const session = { user: { id: actorUserId } };
  if (await isActionRateLimited("rsvp", session.user.id)) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = rsvpTransitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, rsvpId, eventId, eventInstanceId } = parsed.data;
  const ctx = await loadRsvpContext(
    organisationSlug,
    session.user.id,
    rsvpId,
    eventId,
    eventInstanceId,
  );
  if ("error" in ctx && ctx.error) return { ok: false, error: ctx.error };
  if (!("rsvp" in ctx)) return { ok: false, error: "Invalid state." };

  const { org, rsvp } = ctx;
  if (rsvp.teamId) return { ok: false, error: TEAM_MEMBER_TRANSITION_ERROR, code: "TEAM_MEMBER" };
  if (
    rsvp.status !== RsvpStatus.PENDING_APPROVAL &&
    rsvp.status !== RsvpStatus.WAITLISTED
  ) {
    return { ok: false, error: "This RSVP cannot be rejected." };
  }

  const to = attendeeEmail(rsvp);
  const rejected = await prisma.$transaction(async (tx) => {
    const result = await tx.rSVP.updateMany({
      // `teamId: null`: an RSVP that joined a team meanwhile moves only with its team.
      where: { id: rsvp.id, teamId: null, status: { in: [RsvpStatus.PENDING_APPROVAL, RsvpStatus.WAITLISTED] } },
      data: { status: RsvpStatus.REJECTED },
    });
    if (result.count === 1 && to) {
      await enqueueRsvpStatusNotification(tx, {
        to,
        eventTitle: ctx.event?.title ?? ctx.instance!.series.title,
        approved: false,
        recipientName: attendeeName(rsvp),
      });
    }
    return result;
  });
  if (rejected.count !== 1) return { ok: false, error: "This RSVP was changed by another organiser." };
  emitWebhookEvent({ type: "registration.status_changed", rsvpId: rsvp.id, status: RsvpStatus.REJECTED, previousStatus: rsvp.status });

  await recordAuditEvent({ action: "RSVP_REJECTED", actorUserId: session.user.id, organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });

  if (ctx.event) {
    revalidateRsvpPaths({
      orgSlug: org.slug,
      eventSlug: ctx.event.slug,
      eventId: ctx.event.id,
    });
    return { ok: true };
  }

  const instance = ctx.instance!;
  revalidateRsvpPaths({
    orgSlug: org.slug,
    eventInstanceId: instance.id,
  });
  return { ok: true };
}

export async function promoteFromWaitlistForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  if (!actorUserId) {
    return { ok: false, error: "You must be signed in." };
  }
  const session = { user: { id: actorUserId } };
  if (await isActionRateLimited("rsvp", session.user.id)) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = rsvpTransitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, rsvpId, eventId, eventInstanceId } = parsed.data;
  const ctx = await loadRsvpContext(
    organisationSlug,
    session.user.id,
    rsvpId,
    eventId,
    eventInstanceId,
  );
  if ("error" in ctx && ctx.error) return { ok: false, error: ctx.error };
  if (!("rsvp" in ctx)) return { ok: false, error: "Invalid state." };

  const { org, rsvp } = ctx;
  if (rsvp.teamId) return { ok: false, error: TEAM_MEMBER_TRANSITION_ERROR, code: "TEAM_MEMBER" };
  if (rsvp.status !== RsvpStatus.WAITLISTED) {
    return { ok: false, error: "Only waitlisted attendees can be promoted." };
  }

  if (ctx.event) {
    const to = attendeeEmail(rsvp);
    const result = await confirmRsvpWithinCapacity({
      rsvpId: rsvp.id,
      eventId: ctx.event.id,
      expectedStatuses: [RsvpStatus.WAITLISTED],
      ...(to ? { notification: { to, eventTitle: ctx.event.title, checkInToken: rsvp.checkInToken } } : {}),
    });
    if (result === "full") {
      return { ok: false, error: "Event is still at capacity, or only places held for walk-ins are left." };
    }
    if (result !== "confirmed") return { ok: false, error: "This RSVP was changed by another organiser." };
    await recordAuditEvent({ action: "RSVP_WAITLIST_PROMOTED", actorUserId: session.user.id, organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
    revalidateRsvpPaths({
      orgSlug: org.slug,
      eventSlug: ctx.event.slug,
      eventId: ctx.event.id,
    });
    return { ok: true };
  }

  const instance = ctx.instance!;
  const series = instance.series;
  const to = attendeeEmail(rsvp);
  const result = await confirmRsvpWithinCapacity({
    rsvpId: rsvp.id,
    eventInstanceId: instance.id,
    expectedStatuses: [RsvpStatus.WAITLISTED],
    ...(to ? { notification: { to, eventTitle: series.title, checkInToken: rsvp.checkInToken } } : {}),
  });
  if (result === "full") {
    return { ok: false, error: "This occurrence is still at capacity." };
  }
  if (result !== "confirmed") return { ok: false, error: "This RSVP was changed by another organiser." };
  await recordAuditEvent({ action: "RSVP_WAITLIST_PROMOTED", actorUserId: session.user.id, organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
  revalidateRsvpPaths({
    orgSlug: org.slug,
    eventInstanceId: instance.id,
  });
  return { ok: true };
}
