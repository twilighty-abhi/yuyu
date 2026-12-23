import "server-only";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import type { ActionResult } from "@/app/actions/org";
import { z } from "@/lib/zod";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { RegistrationMode, RsvpStatus } from "@prisma/client";
import { promoteOldestWaitlistedTx } from "@/lib/eventPlaces";
import { emitTeamWebhooks, promoteOldestWaitlistedUnit, settleTeamAfterMemberLeft } from "@/lib/teamUnits";
import { emitWebhookEvent, type RsvpWebhookSnapshot } from "@/lib/webhooks/emit";
import { competitionRecordRemovalRefusalTx } from "@/lib/core/submissionLifecycle";
import { cancelActivitiesFirstMessage, mainEntryCancelBlockTx } from "@/lib/core/passMainEntry";

export const DECLINED_REGISTRATION = "This registration was declined by the organiser, so it can't be cancelled here.";

const cancelRsvpSchema = z.object({ checkInToken: z.string().trim().min(8).max(256) }).strict();

/**
 * Cancel an RSVP.  The caller must either:
 *  – be the logged-in user who owns the RSVP, OR
 *  – supply the correct `checkInToken` (for guest cancellation).
 *
 * A registration the organiser declined (REJECTED) cannot be cancelled here:
 * the decision stays on the guest list and the address stays registered.
 *
 * When a CONFIRMED RSVP is cancelled and there are WAITLISTED RSVPs,
 * the oldest waitlisted RSVP is auto-promoted to CONFIRMED, if a place (and,
 * for "registration and walk-in" events, an online place) is free.
 *
 * On a TEAM event (docs/TEAMS.md) the freed thing is a unit: cancelling a
 * team member frees nothing unless they were the last member (the empty team
 * is deleted); a leader's leadership passes to the longest-standing member.
 * Leaving a team is this same cancellation.
 */
export async function cancelRsvpForUser(
  actorUserId: string | null,
  input: unknown,
  options: {
    /**
     * Revalidate the public organisation and event paths (default). The
     * attendance reply form (/attend/:token) turns it off: inside its Server
     * Action a revalidation re-renders the current page, whose link the
     * release has just retired, so the guest would see a 404 instead of
     * "Your place has been released". Both public pages render per request.
     */
    revalidate?: boolean;
    /**
     * The caller has already rate limited this request and cancels several
     * registrations for one capability (an event-group booking's manage link
     * cancelling a whole booking), so the per-ticket check is skipped.
     */
    callerRateLimited?: boolean;
  } = {},
): Promise<ActionResult<{ cancelled: true }>> {
  const parsed = cancelRsvpSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Missing token." };
  }
  const { checkInToken } = parsed.data;
  if (!options.callerRateLimited && (await isActionRateLimited("rsvp", checkInToken))) return { ok: false, error: "Too many cancellation attempts. Please try again shortly." };

  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken: checkInToken.trim() },
    include: {
      event: {
        select: {
          id: true,
          slug: true,
          title: true,
          privacyType: true,
          organisation: { select: { id: true, slug: true } },
        },
      },
      eventInstance: {
        select: {
          id: true,
          series: {
            select: { title: true, privacyType: true, organisation: { select: { id: true, slug: true } } },
          },
        },
      },
    },
  });

  if (!rsvp) {
    return { ok: false, error: "RSVP not found." };
  }

  // Authorization: must own the RSVP
  const session = actorUserId ? { user: { id: actorUserId } } : null;
  const isOwner =
    (rsvp.userId && session?.user?.id === rsvp.userId) ||
    // Guest flow: the token itself is the auth proof
    (!rsvp.userId && !!checkInToken);

  if (!isOwner) {
    return { ok: false, error: "You can only cancel your own registration." };
  }
  // A crew ticket belongs to the crew list (docs/CREW.md), which organisers manage.
  if (rsvp.isCrew) return { ok: false, error: "You're on this event's crew. Ask an organiser to remove you from the crew." };

  const cancellation = await prisma.$transaction(async (tx) => {
    if (rsvp.eventId) {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${rsvp.eventId} FOR UPDATE`;
    } else if (rsvp.eventInstanceId) {
      await tx.$queryRaw`SELECT "id" FROM "EventInstance" WHERE "id" = ${rsvp.eventInstanceId} FOR UPDATE`;
    }
    const current = await tx.rSVP.findUnique({ where: { id: rsvp.id } });
    if (!current) return { error: "RSVP not found." };
    if (current.checkedInAt) return { error: "Cannot cancel — you have already checked in." };
    // The organiser declined this registration. Deleting it would erase the
    // decision and free the person's key for a new registration, so it stays;
    // organisers remove it from Guests (lib/core/rsvpAdmin.ts) if they want.
    if (current.status === RsvpStatus.REJECTED) return { error: DECLINED_REGISTRATION };
    // An event-group pass: a main entry an activity still needs stays (docs/EVENT_GROUPS.md).
    if (current.passId && current.eventId) {
      const blocking = await mainEntryCancelBlockTx(tx, { passId: current.passId, eventId: current.eventId });
      if (blocking) return { error: cancelActivitiesFirstMessage(blocking) };
    }
    if (current.eventId) {
      // After judging starts, a cancellation must not erase a project in the competition (docs/HACKATHON.md).
      const locked = await competitionRecordRemovalRefusalTx(tx, { eventId: current.eventId, teamId: current.teamId, rsvpId: current.id, leavingRsvpId: current.id });
      if (locked) return { error: locked };
    }
    let promotedId: string | null = null;
    const snapshot: RsvpWebhookSnapshot = { id: current.id, eventId: current.eventId, eventInstanceId: current.eventInstanceId, userId: current.userId, guestName: current.guestName, createdAt: current.createdAt, checkedInAt: current.checkedInAt };
    await tx.rSVP.delete({ where: { id: current.id } });
    if (current.eventId) {
      const event = await tx.event.findUnique({
        where: { id: current.eventId },
        select: { id: true, title: true, capacity: true, privacyType: true, registrationMode: true },
      });
      if (event?.registrationMode === RegistrationMode.TEAM) {
        let freedUnit = !current.teamId && current.status === RsvpStatus.CONFIRMED;
        if (current.teamId) {
          const settled = await settleTeamAfterMemberLeft(tx, { teamId: current.teamId, eventId: event.id, leftRsvpId: current.id });
          freedUnit = settled.freedConfirmedUnit;
        }
        const promotedUnit = freedUnit ? await promoteOldestWaitlistedUnit(tx, event) : null;
        // A promoted team raises one webhook per member; a promoted solo RSVP, one.
        return { error: null, snapshot, previousStatus: current.status, promotedId, promotedWebhooks: promotedUnit?.webhooks ?? [] };
      }
    }
    if (current.status === RsvpStatus.CONFIRMED) {
      // Only when a place is really free: a capacity override at the door can
      // leave the event over capacity, and in "registration and walk-in"
      // events the online share may be used up (lib/eventPlaces.ts).
      const target = current.eventId ? { eventId: current.eventId } : { eventInstanceId: current.eventInstanceId! };
      promotedId = await promoteOldestWaitlistedTx(tx, target, rsvp.event?.title ?? rsvp.eventInstance!.series.title);
    }
    return { error: null, snapshot, previousStatus: current.status, promotedId, promotedWebhooks: [] };
  });
  if (cancellation.error) return { ok: false, error: cancellation.error };
  if (cancellation.snapshot && cancellation.previousStatus) {
    emitWebhookEvent({ type: "registration.status_changed", rsvpId: cancellation.snapshot.id, status: "CANCELLED", previousStatus: cancellation.previousStatus, snapshot: cancellation.snapshot });
  }
  if (cancellation.promotedId) {
    emitWebhookEvent({ type: "registration.status_changed", rsvpId: cancellation.promotedId, status: RsvpStatus.CONFIRMED, previousStatus: RsvpStatus.WAITLISTED });
  }
  emitTeamWebhooks(cancellation.promotedWebhooks ?? []);

  await recordAuditEvent({
    action: "RSVP_CANCELLED",
    actorUserId: session?.user?.id ?? null,
    organisationId: rsvp.event?.organisation.id ?? rsvp.eventInstance?.series.organisation.id,
    targetType: "RSVP",
    targetId: rsvp.id,
  });

  // Revalidate public pages
  const orgSlug =
    rsvp.event?.organisation.slug ??
    rsvp.eventInstance?.series.organisation.slug;
  if (orgSlug && options.revalidate !== false) {
    revalidatePath(`/${orgSlug}`);
    if (rsvp.event) {
      revalidatePath(`/${orgSlug}/${rsvp.event.slug}`);
    }
  }

  return { ok: true, data: { cancelled: true } };
}
