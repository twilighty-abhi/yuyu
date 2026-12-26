import "server-only";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { recordAuditEvent } from "@/lib/audit";
import type { ActionResult } from "@/app/actions/org";
import { z } from "@/lib/zod";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { Prisma, RegistrationMode, RsvpStatus } from "@prisma/client";
import { promoteWaitlistedTx } from "@/lib/eventPlaces";
import { dependentChildrenTx, memberName } from "@/lib/familyUnits";
import { emitTeamWebhooks, promoteOldestWaitlistedUnit, settleTeamAfterMemberLeft, type RegistrationStatusWebhook } from "@/lib/teamUnits";
import { emitWebhookEvent, type RsvpWebhookSnapshot } from "@/lib/webhooks/emit";
import { competitionRecordRemovalRefusalTx } from "@/lib/core/submissionLifecycle";
import { cancelActivitiesFirstMessage, mainEntryCancelBlockTx } from "@/lib/core/passMainEntry";

/** A staff pass is removed by the sponsor that named the person, or by the organisers. */
export const STAFF_PASS_CANCEL_ERROR = "This is a staff pass from a sponsor. Ask the sponsor or the organisers to remove it.";
export const SPEAKER_TICKET_CANCEL_ERROR = "This is your speaker ticket. Ask the organisers if you can no longer speak.";

export const DECLINED_REGISTRATION = "This registration was declined by the organiser, so it can't be cancelled here.";

const cancelRsvpSchema = z
  .object({
    checkInToken: z.string().trim().min(8).max(256),
    /**
     * The person confirmed cancelling their children's registrations too
     * (docs/FEATURES.md, "Registering children"). Without it, a parent's
     * cancellation is refused with HAS_CHILDREN and the children's names.
     */
    withChildren: z.boolean().optional(),
  })
  .strict();

/** "Kiran", "Kiran and Meera", "Kiran, Meera and Ravi". */
export function namesList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export function familyCancelMessage(names: readonly string[]): string {
  return `Cancelling this registration also cancels ${namesList(names)}'s, because they were registered with it. Confirm to cancel the whole family.`;
}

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
 *
 * A parent's registration takes the children registered with it along
 * (lib/familyUnits.ts): the caller must confirm with `withChildren`, every
 * child is cancelled in the same transaction, and nobody is cancelled if a
 * child has already checked in. A child's own ticket cancels only that child.
 * The places freed are offered to the waitlist together, so a waiting family
 * can move up as a whole.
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
    /**
     * Why, for the status history (lib/rsvpStatusHistory.ts): the attendance
     * reply's release on "No", or an event-group booking's manage link.
     * Default 'guest-cancel'.
     */
    historyReason?: "attendance-decline" | "pass-cancel";
  } = {},
): Promise<ActionResult<{ cancelled: true; children?: number }>> {
  const parsed = cancelRsvpSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Missing token." };
  }
  const { checkInToken, withChildren } = parsed.data;
  if (!options.callerRateLimited && (await isActionRateLimited("rsvp", checkInToken))) return { ok: false, error: "Too many cancellation attempts. Please try again shortly." };

  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken: checkInToken.trim() },
    include: cancellableRsvpInclude,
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
  // A sponsor staff pass belongs to the sponsor's staff list (docs/SPONSOR_PORTAL.md).
  if (rsvp.sponsorId) return { ok: false, error: STAFF_PASS_CANCEL_ERROR };
  // A speaker ticket belongs to the speaker portal (docs/SPEAKER_PORTAL.md).
  if (rsvp.speakerId) return { ok: false, error: SPEAKER_TICKET_CANCEL_ERROR };

  const cancelled = await cancelLoadedRsvp(rsvp, { withChildren, historyReason: options.historyReason ?? "guest-cancel", byOrganiser: false });
  if (!cancelled.ok) return cancelled;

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

  return cancelled;
}

const CHECKED_IN_ORGANISER = "This person has already checked in, so their registration can't be cancelled.";

export const cancellableRsvpInclude = {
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
} satisfies Prisma.RSVPInclude;

export type CancellableRsvp = Prisma.RSVPGetPayload<{ include: typeof cancellableRsvpInclude }>;

/**
 * The cancellation itself, shared by the guest's own cancellation and the
 * organiser-side one (`cancelRegistrationForActor` in lib/core/rsvpAdmin.ts): under the event (or occurrence) row lock it re-reads
 * the registration, refuses what may not be cancelled, deletes it (and the
 * confirmed family), frees the places to the waitlist, then emits the
 * webhooks after commit. The caller authorised the request and audits it.
 */
export async function cancelLoadedRsvp(
  rsvp: CancellableRsvp,
  params: { withChildren: boolean | undefined; historyReason: "guest-cancel" | "attendance-decline" | "pass-cancel"; byOrganiser: boolean },
): Promise<ActionResult<{ cancelled: true; children?: number }>> {
  const cancellation = await prisma.$transaction(async (tx): Promise<
    | { error: string; code?: "HAS_CHILDREN" }
    | { error: null; snapshot: RsvpWebhookSnapshot; previousStatus: RsvpStatus; promotedIds: string[]; promotedWebhooks: RegistrationStatusWebhook[]; removedChildren: Array<{ snapshot: RsvpWebhookSnapshot; previousStatus: RsvpStatus }> }
  > => {
    if (rsvp.eventId) {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${rsvp.eventId} FOR UPDATE`;
    } else if (rsvp.eventInstanceId) {
      await tx.$queryRaw`SELECT "id" FROM "EventInstance" WHERE "id" = ${rsvp.eventInstanceId} FOR UPDATE`;
    }
    await setRsvpChangeReason(tx, params.historyReason);
    const current = await tx.rSVP.findUnique({ where: { id: rsvp.id } });
    if (!current) return { error: "RSVP not found." };
    if (current.checkedInAt) return { error: params.byOrganiser ? CHECKED_IN_ORGANISER : "Cannot cancel — you have already checked in." };
    // The organiser declined this registration. Deleting it would erase the
    // decision and free the person's key for a new registration, so it stays;
    // organisers remove it from Guests (lib/core/rsvpAdmin.ts) if they want.
    if (current.status === RsvpStatus.REJECTED) return { error: DECLINED_REGISTRATION };
    // An event-group pass: a main entry an activity still needs stays (docs/EVENT_GROUPS.md).
    if (current.passId && current.eventId) {
      const blocking = await mainEntryCancelBlockTx(tx, { passId: current.passId, eventId: current.eventId });
      if (blocking) return { error: cancelActivitiesFirstMessage(blocking) };
    }
    // A parent's registration: the children registered with it go too.
    const children = await dependentChildrenTx(tx, current.id);
    if (children.length > 0) {
      if (!params.withChildren) return { error: familyCancelMessage(children.map(memberName)), code: "HAS_CHILDREN" as const };
      const checkedIn = children.find((child) => child.checkedInAt);
      if (checkedIn) return { error: `${memberName(checkedIn)} has already checked in, so this family can't be cancelled here. Ask the organisers.` };
      for (const child of children) {
        if (child.status === RsvpStatus.REJECTED) continue;
        if (child.passId && child.eventId) {
          const blocking = await mainEntryCancelBlockTx(tx, { passId: child.passId, eventId: child.eventId });
          if (blocking) return { error: `${memberName(child)}: ${cancelActivitiesFirstMessage(blocking)}` };
        }
      }
    }
    if (current.eventId) {
      // After judging starts, a cancellation must not erase a project in the competition (docs/HACKATHON.md).
      const locked = await competitionRecordRemovalRefusalTx(tx, { eventId: current.eventId, teamId: current.teamId, rsvpId: current.id, leavingRsvpId: current.id });
      if (locked) return { error: locked };
    }
    const snapshot: RsvpWebhookSnapshot = { id: current.id, eventId: current.eventId, eventInstanceId: current.eventInstanceId, userId: current.userId, guestName: current.guestName, createdAt: current.createdAt, checkedInAt: current.checkedInAt };
    // Children first (declined ones keep the organiser's decision), then the parent.
    const removedChildren: Array<{ snapshot: RsvpWebhookSnapshot; previousStatus: RsvpStatus }> = [];
    for (const child of children) {
      if (child.status === RsvpStatus.REJECTED) continue;
      await tx.rSVP.delete({ where: { id: child.id } });
      removedChildren.push({ snapshot: { id: child.id, eventId: child.eventId, eventInstanceId: child.eventInstanceId, userId: child.userId, guestName: child.guestName, createdAt: child.createdAt, checkedInAt: null }, previousStatus: child.status });
    }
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
        return { error: null, snapshot, previousStatus: current.status, promotedIds: [], promotedWebhooks: promotedUnit?.webhooks ?? [], removedChildren };
      }
    }
    let promotedIds: string[] = [];
    const freed = [current.status, ...removedChildren.map((child) => child.previousStatus)].filter((status) => status === RsvpStatus.CONFIRMED).length;
    if (freed > 0) {
      // Only when a place is really free: a capacity override at the door can
      // leave the event over capacity, and in "registration and walk-in"
      // events the online share may be used up (lib/eventPlaces.ts).
      const target = current.eventId ? { eventId: current.eventId } : { eventInstanceId: current.eventInstanceId! };
      promotedIds = await promoteWaitlistedTx(tx, target, rsvp.event?.title ?? rsvp.eventInstance!.series.title, freed);
    }
    return { error: null, snapshot, previousStatus: current.status, promotedIds, promotedWebhooks: [], removedChildren };
  });
  if (cancellation.error !== null) return { ok: false, error: cancellation.error, ...("code" in cancellation && cancellation.code ? { code: cancellation.code } : {}) };
  for (const removed of [...cancellation.removedChildren, { snapshot: cancellation.snapshot, previousStatus: cancellation.previousStatus }]) {
    emitWebhookEvent({ type: "registration.status_changed", rsvpId: removed.snapshot.id, status: "CANCELLED", previousStatus: removed.previousStatus, snapshot: removed.snapshot });
  }
  for (const promotedId of cancellation.promotedIds) {
    emitWebhookEvent({ type: "registration.status_changed", rsvpId: promotedId, status: RsvpStatus.CONFIRMED, previousStatus: RsvpStatus.WAITLISTED });
  }
  emitTeamWebhooks(cancellation.promotedWebhooks ?? []);

  return { ok: true, data: { cancelled: true, ...(cancellation.removedChildren.length > 0 ? { children: cancellation.removedChildren.length } : {}) } };
}
