import "server-only";

import { EventPermission, Prisma, RsvpStatus } from "@prisma/client";
import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/app/actions/org";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { eventWebsiteContextForUser } from "@/lib/core/eventProgramme";
import { sponsorContactForToken } from "@/lib/core/sponsorPortalPublic";
import { enqueueRsvpConfirmation } from "@/lib/outbox";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { isSponsorPortalTokenShape } from "@/lib/sponsorPortal";
import {
  addSponsorStaffSchema,
  organiserRemoveSponsorStaffSchema,
  dailyStaffPassCap,
  removeSponsorStaffSchema,
  setSponsorStaffLimitSchema,
  sponsorStaffAttendeeKey,
  sponsorStaffOpen,
} from "@/lib/sponsorStaff";
import { rsvpWebhookSnapshot, rsvpWebhookSnapshotSelect } from "@/lib/teamUnits";
import { emitWebhookEvent } from "@/lib/webhooks/emit";

/*
 * Sponsor staff passes (docs/SPONSOR_PORTAL.md, "Staff passes"; roadmap 6.2,
 * part 2). An organiser with MANAGE_SPONSORS sets how many passes a sponsor
 * may name (0, the default, means none); a sponsor contact names each person
 * through the portal link, the only credential on that side. Each pass is a
 * CONFIRMED registration with `sponsorId` that never counts against the
 * event's capacity (`takesCapacity`, lib/registrationKinds.ts), and the
 * person gets the usual ticket email.
 *
 * The pass's key is `sponsor:<sponsorId>:<email>`, never a guest or account
 * key, so naming an address that already holds a registration neither
 * changes it nor tells the sponsor anything about it: the person simply has
 * a staff pass as well (docs/DECISIONS.md, 2026-12-25).
 *
 * Every change takes the EventSponsor row lock, so the limit holds under
 * concurrent adds and an organiser lowering it. Audit metadata holds ids and
 * counts only, never a name, email or ticket token.
 */

const NO_PERMISSION = "You do not have permission to manage sponsors for this event.";
const NOT_FOUND = "That sponsor is no longer on this event.";
const CLOSED = "This sponsor portal link no longer works. Ask the organisers for a new one.";
const STAFF_CLOSED = "This event has ended or was cancelled, so staff passes can no longer change.";
const STAFF_GONE = "That person is no longer on your staff list.";
const DAY_MS = 86_400_000;

function fail<T = void>(error: string): ActionResult<T> {
  return { ok: false, error };
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function lockSponsor(tx: Prisma.TransactionClient, sponsorId: string) {
  await tx.$queryRaw`SELECT "id" FROM "EventSponsor" WHERE "id" = ${sponsorId} FOR UPDATE`;
}

function revalidateDashboard(orgSlug: string, eventId: string) {
  revalidatePath(`/dashboard/${orgSlug}/event/${eventId}`);
}

/* ---------- Organisers (MANAGE_SPONSORS) ---------- */

async function organiserContext(userId: string | null, input: { organisationSlug: string; eventId: string }) {
  return eventWebsiteContextForUser(userId, input, EventPermission.MANAGE_SPONSORS);
}

/**
 * Set how many staff passes a sponsor may name. Refused below the number it
 * already has: the organiser removes passes first, so nobody loses a ticket
 * by surprise.
 */
export async function setSponsorStaffLimitForUser(userId: string | null, input: unknown): Promise<ActionResult<{ limit: number }>> {
  const parsed = setSponsorStaffLimitSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues.find((item) => item.path[0] === "limit");
    return fail(issue?.message ?? "Invalid staff pass limit.");
  }
  const c = await organiserContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const { limit } = parsed.data;
  const outcome = await prisma.$transaction(async (tx) => {
    const sponsor = await tx.eventSponsor.findFirst({ where: { id: parsed.data.sponsorId, eventId: c.event.id }, select: { id: true } });
    if (!sponsor) return { ok: false as const, error: NOT_FOUND };
    await lockSponsor(tx, sponsor.id);
    const used = await tx.rSVP.count({ where: { sponsorId: sponsor.id } });
    if (limit < used) return { ok: false as const, error: `This sponsor already has ${used} staff ${used === 1 ? "pass" : "passes"}. Remove some first, or set ${used} or more.` };
    await tx.eventSponsor.updateMany({ where: { id: sponsor.id, eventId: c.event.id }, data: { staffPassLimit: limit } });
    await recordAuditEvent({ action: "SPONSOR_STAFF_LIMIT_SET", actorUserId: c.session.user.id, organisationId: c.org.id, targetType: "EventSponsor", targetId: sponsor.id, metadata: { limit }, client: tx });
    return { ok: true as const };
  });
  if (!outcome.ok) return fail(outcome.error);
  revalidateDashboard(c.org.slug, c.event.id);
  return { ok: true, data: { limit } };
}

/** Remove one staff pass (its ticket and any check-in), at any time. */
export async function removeSponsorStaffForUser(userId: string | null, input: unknown): Promise<ActionResult> {
  const parsed = organiserRemoveSponsorStaffSchema.safeParse(input);
  if (!parsed.success) return fail("Invalid staff pass.");
  const c = await organiserContext(userId, parsed.data);
  if (!c) return fail(NO_PERMISSION);
  const removed = await prisma.$transaction(async (tx) => {
    const pass = await tx.rSVP.findFirst({ where: { id: parsed.data.staffId, eventId: c.event.id, sponsorId: { not: null } }, select: { ...rsvpWebhookSnapshotSelect, sponsorId: true } });
    if (!pass?.sponsorId) return null;
    await lockSponsor(tx, pass.sponsorId);
    await setRsvpChangeReason(tx, "organiser-remove");
    const deleted = await tx.rSVP.deleteMany({ where: { id: pass.id, eventId: c.event.id, sponsorId: pass.sponsorId } });
    if (deleted.count !== 1) return null;
    await recordAuditEvent({
      action: "SPONSOR_STAFF_REMOVED",
      actorUserId: c.session.user.id,
      organisationId: c.org.id,
      targetType: "EventSponsor",
      targetId: pass.sponsorId,
      metadata: { byOrganiser: true, checkedIn: pass.checkedInAt !== null },
      client: tx,
    });
    return pass;
  });
  if (!removed) return fail("That staff pass is no longer on this event.");
  emitWebhookEvent({ type: "registration.status_changed", rsvpId: removed.id, status: "CANCELLED", previousStatus: RsvpStatus.CONFIRMED, snapshot: rsvpWebhookSnapshot(removed) });
  revalidateDashboard(c.org.slug, c.event.id);
  return { ok: true };
}

/* ---------- Sponsor contacts (portal link) ---------- */

/**
 * The contact names one person for a staff pass. The person gets a confirmed
 * ticket outside capacity and the ticket email. Naming an address the sponsor
 * already named is refused (that is the sponsor's own list); any other
 * registration the address holds is neither touched nor mentioned.
 */
export async function addSponsorStaffWithToken(rawToken: unknown, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  if (!isSponsorPortalTokenShape(rawToken)) return fail(CLOSED);
  if (await isActionRateLimited("action", rawToken)) return fail("Too many changes. Please try again shortly.");
  const contact = await sponsorContactForToken(rawToken, now);
  if (!contact) return fail(CLOSED);
  const parsed = addSponsorStaffSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(issue?.path[0] === "email" ? "Enter a valid email address." : "Enter the person's name (up to 120 characters).");
  }
  const { sponsor } = contact;
  const { name, email } = parsed.data;
  let created: Prisma.RSVPGetPayload<{ select: typeof rsvpWebhookSnapshotSelect }> | null = null;
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      await lockSponsor(tx, sponsor.id);
      const current = await tx.eventSponsor.findUnique({
        where: { id: sponsor.id },
        select: { staffPassLimit: true, event: { select: { id: true, title: true, status: true, endDateTime: true } } },
      });
      if (!current || current.event.id !== sponsor.eventId) return { ok: false as const, error: CLOSED };
      if (current.staffPassLimit <= 0) return { ok: false as const, error: "The organisers have not given you any staff passes." };
      if (!sponsorStaffOpen(current.event, now)) return { ok: false as const, error: STAFF_CLOSED };
      const used = await tx.rSVP.count({ where: { sponsorId: sponsor.id } });
      if (used >= current.staffPassLimit) {
        return { ok: false as const, error: `You have used all ${current.staffPassLimit} staff ${current.staffPassLimit === 1 ? "pass" : "passes"}. Remove someone first, or ask the organisers for more.` };
      }
      // Each pass emails a ticket to an address the sponsor typed, so removing
      // and naming again is capped per day (counted from the audit trail).
      const sentToday = await tx.auditEvent.count({ where: { action: "SPONSOR_STAFF_ADDED", targetId: sponsor.id, createdAt: { gt: new Date(now.getTime() - DAY_MS) } } });
      if (sentToday >= dailyStaffPassCap(current.staffPassLimit)) return { ok: false as const, error: "You have sent many staff passes today. Try again tomorrow, or ask the organisers." };
      await setRsvpChangeReason(tx, "register");
      const rsvp = await tx.rSVP.create({
        data: {
          eventId: current.event.id,
          guestEmail: email,
          guestName: name,
          attendeeKey: sponsorStaffAttendeeKey(sponsor.id, email),
          status: RsvpStatus.CONFIRMED,
          sponsorId: sponsor.id,
        },
        select: { ...rsvpWebhookSnapshotSelect, checkInToken: true },
      });
      await enqueueRsvpConfirmation(tx, { to: email, eventTitle: current.event.title, status: RsvpStatus.CONFIRMED, checkInToken: rsvp.checkInToken });
      await recordAuditEvent({ action: "SPONSOR_STAFF_ADDED", organisationId: sponsor.event.organisationId, targetType: "EventSponsor", targetId: sponsor.id, metadata: { used: used + 1, limit: current.staffPassLimit }, client: tx });
      const { checkInToken: _token, ...snapshot } = rsvp;
      void _token;
      return { ok: true as const, snapshot };
    });
    if (!outcome.ok) return fail(outcome.error);
    created = outcome.snapshot;
  } catch (error) {
    if (isUniqueViolation(error)) return fail("This person already has one of your staff passes.");
    throw error;
  }
  if (created) emitWebhookEvent({ type: "registration.created", rsvpId: created.id });
  revalidateDashboard(sponsor.event.organisation.slug, sponsor.event.id);
  return { ok: true };
}

/**
 * The contact removes one of their own sponsor's staff passes, until the
 * event ends and only before the person checked in (attendance stays on
 * record; organisers can still remove it).
 */
export async function removeSponsorStaffWithToken(rawToken: unknown, input: unknown, now: Date = new Date()): Promise<ActionResult> {
  if (!isSponsorPortalTokenShape(rawToken)) return fail(CLOSED);
  if (await isActionRateLimited("action", rawToken)) return fail("Too many changes. Please try again shortly.");
  const contact = await sponsorContactForToken(rawToken, now);
  if (!contact) return fail(CLOSED);
  const parsed = removeSponsorStaffSchema.safeParse(input);
  if (!parsed.success) return fail(STAFF_GONE);
  const { sponsor } = contact;
  const outcome = await prisma.$transaction(async (tx) => {
    await lockSponsor(tx, sponsor.id);
    // Matched through the contact's own sponsor: another sponsor's pass is "not on your list".
    const pass = await tx.rSVP.findFirst({ where: { id: parsed.data.staffId, sponsorId: sponsor.id, eventId: sponsor.eventId }, select: rsvpWebhookSnapshotSelect });
    if (!pass) return { ok: false as const, error: STAFF_GONE };
    const event = await tx.event.findUnique({ where: { id: sponsor.eventId }, select: { status: true, endDateTime: true } });
    if (!event || !sponsorStaffOpen(event, now)) return { ok: false as const, error: STAFF_CLOSED };
    if (pass.checkedInAt) return { ok: false as const, error: "This person has already checked in, so their pass stays. Ask the organisers if it must go." };
    await setRsvpChangeReason(tx, "organiser-remove");
    const deleted = await tx.rSVP.deleteMany({ where: { id: pass.id, sponsorId: sponsor.id, checkedInAt: null } });
    if (deleted.count !== 1) return { ok: false as const, error: STAFF_GONE };
    await recordAuditEvent({ action: "SPONSOR_STAFF_REMOVED", organisationId: sponsor.event.organisationId, targetType: "EventSponsor", targetId: sponsor.id, metadata: { byOrganiser: false, checkedIn: false }, client: tx });
    return { ok: true as const, pass };
  });
  if (!outcome.ok) return fail(outcome.error);
  emitWebhookEvent({ type: "registration.status_changed", rsvpId: outcome.pass.id, status: "CANCELLED", previousStatus: RsvpStatus.CONFIRMED, snapshot: rsvpWebhookSnapshot(outcome.pass) });
  revalidateDashboard(sponsor.event.organisation.slug, sponsor.event.id);
  return { ok: true };
}
