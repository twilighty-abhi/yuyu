import "server-only";

import { Prisma, RsvpStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { canManageRegistrationsFor } from "@/lib/eventAccess";
import { confirmRsvpWithinCapacity } from "@/lib/rsvpCapacity";
import { RSVP_CHANGED_CONCURRENTLY_MESSAGE } from "@/lib/transactionBusy";
import { rsvpTransitionSchema } from "@/lib/validators";
import type { ActionResult } from "@/app/actions/org";
import { flattenZodErrors } from "@/app/actions/utils";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { familyMembersTx, memberEmail } from "@/lib/familyUnits";
import { notifyFamilyStatusTx } from "@/lib/eventPlaces";
import { actorAuditFields, actorMayAct, forSignedInUser, isActorRateLimited, missingScope, reserveActorNotification, resolveActorOrganisation, userActor, type ActorNotifyOptions, type CoreActor } from "@/lib/core/actor";

class FamilyChangedError extends Error {}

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
  actor: CoreActor,
  organisationSlug: string,
  rsvpId: string,
  eventId: string | undefined,
  eventInstanceId: string | undefined,
) {
  const org = await resolveActorOrganisation(actor, organisationSlug);
  if (!org) return { error: "Organisation not found." as const };

  // Users: organisation OWNER/ADMIN, or the exact MANAGE_REGISTRATIONS grant
  // on the event or series. API clients: their own organisation and the
  // registrations:manage scope (lib/core/actor.ts); the event or occurrence
  // is then looked up inside that organisation only.
  if (!(await actorMayAct(actor, org.id, "registrations:manage", (userId) => canManageRegistrationsFor({ userId, organisationId: org.id, eventId, eventInstanceId })))) {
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

/**
 * Who an approve, decline, promote or re-accept acts on: the person's whole
 * family by default (a parent and the children they registered, every member
 * still in one of `statuses`, parent first, lib/familyUnits.ts), or the person
 * alone with `onlyThisPerson`. One email goes to the parent for the family.
 */
async function actingFamily(
  rsvp: { id: string; checkInToken: string; guestEmail: string | null; user: { email: string | null } | null },
  statuses: RsvpStatus[],
  onlyThisPerson: boolean | undefined,
) {
  const rsvpId = rsvp.id;
  const members = (await familyMembersTx(prisma as unknown as Prisma.TransactionClient, rsvpId)) ?? [];
  const acting = onlyThisPerson ? members.filter((member) => member.id === rsvpId) : members.filter((member) => statuses.includes(member.status));
  // The person acted on always leads the update (its own checks use it); the email goes to the parent's address.
  const self = acting.find((member) => member.id === rsvpId);
  const ordered = self ? acting : [];
  const companions = ordered.filter((member) => member.id !== rsvpId);
  const lead = ordered[0];
  const notification = (eventTitle: string) => {
    if (!lead) {
      // Outside a family (or not found): the person's own email, as before.
      const to = attendeeEmail(rsvp);
      return to ? { notification: { to, eventTitle, checkInToken: rsvp.checkInToken } } : {};
    }
    const to = memberEmail(lead);
    return to ? { notification: { to, eventTitle, checkInToken: lead.checkInToken, ...(ordered.length > 1 ? { children: ordered.slice(1).map((member) => member.checkInToken) } : {}) } } : {};
  };
  return { members: ordered, companionIds: companions.map((member) => member.id), notification };
}

/**
 * Run a status change with the actor's email decision (lib/core/actor.ts):
 * a user's change always emails the guest; an API client's only with
 * `notify`, reserved from its daily cap first. The reservation is given back
 * unless `change` reports that an email was queued.
 */
async function withActorNotification<T>(
  actor: CoreActor,
  options: ActorNotifyOptions,
  change: (notify: boolean) => Promise<{ result: T; queued: boolean }>,
): Promise<{ ok: false; error: string; code: "CONFIRMATION_EMAIL_LIMIT" } | { ok: true; result: T }> {
  const email = await reserveActorNotification(actor, options);
  if (!email.ok) return email;
  let outcome: { result: T; queued: boolean };
  try {
    outcome = await change(email.notify);
  } catch (error) {
    await email.release();
    throw error;
  }
  if (!outcome.queued) await email.release();
  return { ok: true, result: outcome.result };
}

/** Team registrations change status only as a whole team (docs/TEAMS.md). */
const TEAM_MEMBER_TRANSITION_ERROR = "This registration belongs to a team. Approve, reject or promote the whole team from the Teams view.";

function attendeeEmail(rsvp: {
  guestEmail: string | null;
  user: { email: string | null } | null;
}): string | null {
  return rsvp.user?.email?.trim() || rsvp.guestEmail;
}


export async function approveRsvpForUser(actorUserId: string | null, input: unknown): Promise<ActionResult> {
  return forSignedInUser(actorUserId, (actor) => approveRsvpForActor(actor, input));
}

/**
 * `approveRsvpForUser` for any actor; an API client needs the
 * registrations:manage scope, and the approval email (with the ticket link)
 * goes only with `notify`, within the client's daily cap (lib/core/actor.ts).
 */
export async function approveRsvpForActor(actor: CoreActor, input: unknown, options: ActorNotifyOptions = {}): Promise<ActionResult> {
  const scopeRefusal = missingScope(actor, "registrations:manage");
  if (scopeRefusal) return scopeRefusal;
  if (await isActorRateLimited(actor, "rsvp")) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = rsvpTransitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, rsvpId, eventId, eventInstanceId } = parsed.data;
  const ctx = await loadRsvpContext(actor, organisationSlug, rsvpId, eventId, eventInstanceId);
  if ("error" in ctx && ctx.error) return { ok: false, error: ctx.error };
  if (!("rsvp" in ctx)) return { ok: false, error: "Invalid state." };

  const { org, rsvp } = ctx;
  if (rsvp.teamId) return { ok: false, error: TEAM_MEMBER_TRANSITION_ERROR, code: "TEAM_MEMBER" };
  if (rsvp.status !== RsvpStatus.PENDING_APPROVAL) {
    return { ok: false, error: "Only pending requests can be approved." };
  }

  if (ctx.event) {
    const family = await actingFamily(rsvp, [RsvpStatus.PENDING_APPROVAL], parsed.data.onlyThisPerson);
    const notification = family.notification(ctx.event.title);
    const event = ctx.event;
    const changed = await withActorNotification(actor, options, async (notify) => {
      const result = await confirmRsvpWithinCapacity({
        rsvpId: rsvp.id,
        eventId: event.id,
        expectedStatuses: [RsvpStatus.PENDING_APPROVAL],
        historyReason: "approve",
        requireOpen: true,
        ...(family.companionIds.length > 0 ? { companionIds: family.companionIds } : {}),
        ...(notify ? notification : {}),
      });
      return { result, queued: notify && "notification" in notification && result === "confirmed" };
    });
    if (!changed.ok) return changed;
    const result = changed.result;
    if (result === "closed") {
      return { ok: false, error: "This event is no longer open for approvals." };
    }
    if (result === "full") {
      return {
        ok: false,
        error: family.companionIds.length > 0
          ? `There aren't enough places for this family of ${family.companionIds.length + 1}. Free places first, or approve one person on their own.`
          : "Event is at capacity. Free a spot or promote from waitlist first.",
      };
    }
    if (result !== "confirmed") return { ok: false, error: RSVP_CHANGED_CONCURRENTLY_MESSAGE };
    await recordAuditEvent({ action: "RSVP_APPROVED", ...actorAuditFields(actor), organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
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
  const changed = await withActorNotification(actor, options, async (notify) => {
    const result = await confirmRsvpWithinCapacity({
      rsvpId: rsvp.id,
      eventInstanceId: instance.id,
      expectedStatuses: [RsvpStatus.PENDING_APPROVAL],
      historyReason: "approve",
      requireOpen: true,
      ...(notify && to ? { notification: { to, eventTitle: series.title, checkInToken: rsvp.checkInToken } } : {}),
    });
    return { result, queued: notify && Boolean(to) && result === "confirmed" };
  });
  if (!changed.ok) return changed;
  const result = changed.result;
  if (result === "closed") {
    return { ok: false, error: "This occurrence is no longer open for approvals." };
  }
  if (result === "full") {
    return {
      ok: false,
      error: "This occurrence is at capacity.",
    };
  }
  if (result !== "confirmed") return { ok: false, error: RSVP_CHANGED_CONCURRENTLY_MESSAGE };
  await recordAuditEvent({ action: "RSVP_APPROVED", ...actorAuditFields(actor), organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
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
  const ctx = await loadRsvpContext(userActor(actorUserId), organisationSlug, rsvpId, eventId, eventInstanceId);
  if ("error" in ctx && ctx.error) return { ok: false, error: ctx.error };
  if (!("rsvp" in ctx)) return { ok: false, error: "Invalid state." };

  const { org, rsvp } = ctx;
  // A declined team stays declined as a whole; its members are not re-accepted one by one.
  if (rsvp.teamId) return { ok: false, error: "This registration belongs to a declined team. Team members cannot be re-accepted one by one.", code: "TEAM_MEMBER" };
  if (rsvp.status !== RsvpStatus.REJECTED) {
    return { ok: false, error: "Only declined registrations can be re-accepted." };
  }

  const eventTitle = ctx.event?.title ?? ctx.instance!.series.title;
  const family = await actingFamily(rsvp, [RsvpStatus.REJECTED], parsed.data.onlyThisPerson);
  const result = await confirmRsvpWithinCapacity({
    rsvpId: rsvp.id,
    ...(ctx.event ? { eventId: ctx.event.id } : { eventInstanceId: ctx.instance!.id }),
    expectedStatuses: [RsvpStatus.REJECTED],
    historyReason: "reaccept",
    requireOpen: true,
    whenFull: "waitlist",
    ...(family.companionIds.length > 0 ? { companionIds: family.companionIds } : {}),
    ...family.notification(eventTitle),
  });
  if (result === "closed") {
    return {
      ok: false,
      error: ctx.event ? "This event is no longer open for approvals." : "This occurrence is no longer open for approvals.",
    };
  }
  if (result !== "confirmed" && result !== "waitlisted") {
    return { ok: false, error: RSVP_CHANGED_CONCURRENTLY_MESSAGE };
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
  return forSignedInUser(actorUserId, (actor) => rejectRsvpForActor(actor, input));
}

/**
 * `rejectRsvpForUser` for any actor; an API client needs the
 * registrations:manage scope, and the decline email goes only with
 * `notify`, within the client's daily cap (lib/core/actor.ts).
 */
export async function rejectRsvpForActor(actor: CoreActor, input: unknown, options: ActorNotifyOptions = {}): Promise<ActionResult> {
  const scopeRefusal = missingScope(actor, "registrations:manage");
  if (scopeRefusal) return scopeRefusal;
  if (await isActorRateLimited(actor, "rsvp")) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = rsvpTransitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, rsvpId, eventId, eventInstanceId } = parsed.data;
  const ctx = await loadRsvpContext(actor, organisationSlug, rsvpId, eventId, eventInstanceId);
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

  const declinable = [RsvpStatus.PENDING_APPROVAL, RsvpStatus.WAITLISTED];
  const family = await actingFamily(rsvp, declinable, parsed.data.onlyThisPerson);
  const ids = family.members.length > 0 ? family.members.map((member) => member.id) : [rsvp.id];
  const eventTitle = ctx.event?.title ?? ctx.instance!.series.title;
  const changed = await withActorNotification(actor, options, async (notify) => {
    const result = await prisma.$transaction(async (tx) => {
      await setRsvpChangeReason(tx, "decline");
      const updated = await tx.rSVP.updateMany({
        // `teamId: null`: an RSVP that joined a team meanwhile moves only with its team.
        where: { id: { in: ids }, teamId: null, status: { in: declinable } },
        data: { status: RsvpStatus.REJECTED },
      });
      if (updated.count !== ids.length) throw new FamilyChangedError();
      // One email for the family, to the parent, naming everyone declined.
      if (notify && family.members.length > 0) await notifyFamilyStatusTx(tx, family.members, { eventTitle, approved: false });
      return updated;
    }).catch((error: unknown) => {
      if (error instanceof FamilyChangedError) return { count: 0 };
      throw error;
    });
    return { result, queued: notify && family.members.length > 0 && result.count === ids.length };
  });
  if (!changed.ok) return changed;
  const rejected = changed.result;
  if (rejected.count !== ids.length) return { ok: false, error: RSVP_CHANGED_CONCURRENTLY_MESSAGE };
  for (const member of family.members.length > 0 ? family.members : [{ id: rsvp.id, status: rsvp.status }]) {
    emitWebhookEvent({ type: "registration.status_changed", rsvpId: member.id, status: RsvpStatus.REJECTED, previousStatus: member.status });
  }

  await recordAuditEvent({ action: "RSVP_REJECTED", ...actorAuditFields(actor), organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });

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
  return forSignedInUser(actorUserId, (actor) => promoteFromWaitlistForActor(actor, input));
}

/**
 * `promoteFromWaitlistForUser` for any actor; an API client needs the
 * registrations:manage scope, and the confirmation email (with the ticket
 * link) goes only with `notify`, within the client's daily cap
 * (lib/core/actor.ts).
 */
export async function promoteFromWaitlistForActor(actor: CoreActor, input: unknown, options: ActorNotifyOptions = {}): Promise<ActionResult> {
  const scopeRefusal = missingScope(actor, "registrations:manage");
  if (scopeRefusal) return scopeRefusal;
  if (await isActorRateLimited(actor, "rsvp")) return { ok: false, error: "Too many attendee updates. Try again shortly." };

  const parsed = rsvpTransitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, rsvpId, eventId, eventInstanceId } = parsed.data;
  const ctx = await loadRsvpContext(actor, organisationSlug, rsvpId, eventId, eventInstanceId);
  if ("error" in ctx && ctx.error) return { ok: false, error: ctx.error };
  if (!("rsvp" in ctx)) return { ok: false, error: "Invalid state." };

  const { org, rsvp } = ctx;
  if (rsvp.teamId) return { ok: false, error: TEAM_MEMBER_TRANSITION_ERROR, code: "TEAM_MEMBER" };
  if (rsvp.status !== RsvpStatus.WAITLISTED) {
    return { ok: false, error: "Only waitlisted attendees can be promoted." };
  }

  if (ctx.event) {
    const family = await actingFamily(rsvp, [RsvpStatus.WAITLISTED], parsed.data.onlyThisPerson);
    const notification = family.notification(ctx.event.title);
    const event = ctx.event;
    const changed = await withActorNotification(actor, options, async (notify) => {
      const result = await confirmRsvpWithinCapacity({
        rsvpId: rsvp.id,
        eventId: event.id,
        expectedStatuses: [RsvpStatus.WAITLISTED],
        historyReason: "promote",
        ...(family.companionIds.length > 0 ? { companionIds: family.companionIds } : {}),
        ...(notify ? notification : {}),
      });
      return { result, queued: notify && "notification" in notification && result === "confirmed" };
    });
    if (!changed.ok) return changed;
    const result = changed.result;
    if (result === "full") {
      return {
        ok: false,
        error: family.companionIds.length > 0
          ? `There aren't enough places for this family of ${family.companionIds.length + 1}. Free places first, or give one person a spot on their own.`
          : "Event is still at capacity, or only places held for walk-ins are left.",
      };
    }
    if (result !== "confirmed") return { ok: false, error: RSVP_CHANGED_CONCURRENTLY_MESSAGE };
    await recordAuditEvent({ action: "RSVP_WAITLIST_PROMOTED", ...actorAuditFields(actor), organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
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
  const changed = await withActorNotification(actor, options, async (notify) => {
    const result = await confirmRsvpWithinCapacity({
      rsvpId: rsvp.id,
      eventInstanceId: instance.id,
      expectedStatuses: [RsvpStatus.WAITLISTED],
      historyReason: "promote",
      ...(notify && to ? { notification: { to, eventTitle: series.title, checkInToken: rsvp.checkInToken } } : {}),
    });
    return { result, queued: notify && Boolean(to) && result === "confirmed" };
  });
  if (!changed.ok) return changed;
  const result = changed.result;
  if (result === "full") {
    return { ok: false, error: "This occurrence is still at capacity." };
  }
  if (result !== "confirmed") return { ok: false, error: RSVP_CHANGED_CONCURRENTLY_MESSAGE };
  await recordAuditEvent({ action: "RSVP_WAITLIST_PROMOTED", ...actorAuditFields(actor), organisationId: org.id, targetType: "RSVP", targetId: rsvp.id });
  revalidateRsvpPaths({
    orgSlug: org.slug,
    eventInstanceId: instance.id,
  });
  return { ok: true };
}
