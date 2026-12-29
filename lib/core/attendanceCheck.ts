import "server-only";

import { revalidatePath } from "next/cache";
import { AttendanceResponse, EventStatus, Prisma, RsvpStatus } from "@prisma/client";
import { guestRegistration } from "@/lib/registrationKinds";
import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { canManageRegistrationsFor } from "@/lib/eventAccess";
import { attendanceCheckRefSchema, attendanceCheckSettingsSchema, attendanceLinkSchema, attendanceReplySchema } from "@/lib/validators";
import type { ActionResult } from "@/app/actions/org";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { enqueueAttendanceChecks, type AttendanceCheckPayload } from "@/lib/outbox";
import { startOutboxWorker } from "@/lib/outboxWorker";
import { attendancePath, generateAttendanceToken, hashAttendanceToken, isAttendanceTokenShape } from "@/lib/attendanceToken";
import {
  ATTENDANCE_REMINDER_INTERVAL_MS,
  attendanceCheckOpen,
  isAttendanceCheckRecipient,
  attendanceReplyClosedReason,
  type AttendanceReplyClosed,
  type AttendanceResponseValue,
  type AttendanceSummary,
} from "@/lib/attendanceCheck";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { optedOutAddresses } from "@/lib/email/preferences";
import { normaliseEmailAddress } from "@/lib/email/emailKey";

/*
 * Attendance confirmation ("Are you still coming?", docs/FEATURES.md).
 *
 * MANUAL ONLY: nothing in this file runs on a timer, and the outbox worker
 * never creates an AttendanceCheck. Every email is queued by an explicit
 * organiser action (send, or remind people who have not replied), with the
 * exact permission of the Emails tab's broadcasts: organisation OWNER/ADMIN
 * (`guests.email`, as in lib/core/broadcasts.ts). No collaborator grant
 * covers emailing guests.
 *
 * Releasing places is registration management: turning release-on-decline on
 * or off, and sharing one guest's link by hand (a link that can cancel that
 * registration), also need `canManageRegistrationsFor` on the event
 * (`events.manage`, `guests.manage`, or the event's MANAGE_REGISTRATIONS
 * grant). Sending to every guest stays on `guests.email`: it releases places
 * only when someone with registration management turned the switch on.
 *
 * Recipients are CONFIRMED registrations of this one-off event, one email per
 * person (each team member individually). The unique `rsvpId` plus the Event
 * row lock make a send idempotent: clicking twice, or two organisers at once,
 * never asks anyone twice.
 */

/** Audit actions; the Emails card reads the latest send and the release count from them. */
export const ATTENDANCE_AUDIT = {
  sent: "ATTENDANCE_CHECK_SENT",
  reminded: "ATTENDANCE_CHECK_REMINDED",
  settings: "ATTENDANCE_CHECK_SETTINGS_UPDATED",
  released: "ATTENDANCE_CHECK_RELEASED",
  linkShared: "ATTENDANCE_CHECK_LINK_SHARED",
} as const;

type Context =
  | { ok: false; error: string }
  | {
      ok: true;
      org: { id: string; slug: string };
      event: { id: string; title: string; status: EventStatus; startDateTime: Date; attendanceCheckReleaseOnDecline: boolean };
    };

const SEND_PERMISSION_ERROR = "You do not have permission to email attendees.";
/** Release-on-decline and hand-shared links can cancel registrations (docs/PERMISSIONS.md, footnote 4). */
export const RELEASE_PERMISSION_ERROR = "You need permission to manage this event's registrations to do this.";

async function mayReleasePlaces(userId: string, context: Extract<Context, { ok: true }>): Promise<boolean> {
  return canManageRegistrationsFor({ userId, organisationId: context.org.id, eventId: context.event.id });
}
const CANCELLED_ERROR = "This event is cancelled, so guests cannot be asked.";

/** The broadcast composer's access rule, exactly: organisation owners and admins of the event's organisation. */
export const GROUPED_EVENT_ATTENDANCE_ERROR = "Attendance confirmation isn't available for events in an event group yet.";

async function requireAttendanceContext(userId: string, organisationSlug: string, eventId: string): Promise<Context> {
  const org = await prisma.organisation.findUnique({ where: { slug: organisationSlug }, select: { id: true, slug: true } });
  if (!org) return { ok: false, error: "Organisation not found." };
  const membership = await getMembership(userId, org.id);
  // The broadcast composer's rule: guests.email.
  if (!hasOrgPermission(membership, "guests.email")) return { ok: false, error: SEND_PERMISSION_ERROR };
  const event = await prisma.event.findFirst({
    where: { id: eventId, organisationId: org.id },
    select: { id: true, title: true, status: true, startDateTime: true, attendanceCheckReleaseOnDecline: true, eventGroupId: true },
  });
  if (!event) return { ok: false, error: "Event not found." };
  // Attendance confirmation is per registration and per email; in an event
  // group several people share the contact's email (docs/EVENT_GROUPS.md).
  if (event.eventGroupId) return { ok: false, error: GROUPED_EVENT_ATTENDANCE_ERROR };
  return { ok: true, org, event };
}

/**
 * CONFIRMED attendee registrations of the event that have not been asked yet.
 * Crew (docs/CREW.md) run the event and are never asked. Children a parent
 * registered are never asked either: the parent's one email covers the
 * family, and releasing the parent's place releases the children's.
 */
function unaskedWhere(eventId: string): Prisma.RSVPWhereInput {
  return { eventId, status: RsvpStatus.CONFIRMED, ...guestRegistration, attendanceCheck: { is: null }, NOT: { attendeeKey: { startsWith: "child:" } } };
}

/** Not-replied checks of still-confirmed guests whose last email is at least 12 hours old. */
function remindableWhere(eventId: string, now: Date): Prisma.AttendanceCheckWhereInput {
  return {
    eventId,
    response: null,
    sentAt: { lte: new Date(now.getTime() - ATTENDANCE_REMINDER_INTERVAL_MS) },
    rsvp: { status: RsvpStatus.CONFIRMED, ...guestRegistration },
  };
}

export type AttendanceCheckStatus = AttendanceSummary & {
  /**
   * Confirmed guests not asked yet who unsubscribed from this event's emails
   * (docs/EMAIL_PREFERENCES.md). A send leaves them out, so `notAsked` does
   * not count them.
   */
  notAskedUnsubscribed: number;
  releaseOnDecline: boolean;
  lastSent: { at: string; byName: string | null; recipientCount: number | null } | null;
};

/**
 * Counts for the Emails card, the Overview line and the Guests chips. Callers
 * have already authorised the viewer for the event. Names only, never emails.
 */
export async function loadAttendanceCheckStatus(event: { id: string; organisationId: string; attendanceCheckReleaseOnDecline: boolean }, now: Date = new Date()): Promise<AttendanceCheckStatus> {
  const [coming, notComing, noReply, notAsked, remindable, released, last] = await Promise.all([
    prisma.attendanceCheck.count({ where: { eventId: event.id, response: AttendanceResponse.ATTENDING } }),
    prisma.attendanceCheck.count({ where: { eventId: event.id, response: AttendanceResponse.NOT_ATTENDING } }),
    prisma.attendanceCheck.count({ where: { eventId: event.id, response: null, rsvp: { status: RsvpStatus.CONFIRMED, ...guestRegistration } } }),
    prisma.rSVP.count({ where: unaskedWhere(event.id) }),
    prisma.attendanceCheck.count({ where: remindableWhere(event.id, now) }),
    prisma.auditEvent.count({ where: { organisationId: event.organisationId, action: ATTENDANCE_AUDIT.released, targetType: "Event", targetId: event.id } }),
    prisma.auditEvent.findFirst({
      where: { organisationId: event.organisationId, action: { in: [ATTENDANCE_AUDIT.sent, ATTENDANCE_AUDIT.reminded] }, targetType: "Event", targetId: event.id },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, metadata: true, actor: { select: { name: true } } },
    }),
  ]);
  const metadata = last?.metadata && typeof last.metadata === "object" && !Array.isArray(last.metadata) ? (last.metadata as Record<string, unknown>) : null;
  const notAskedUnsubscribed = notAsked > 0 ? await countUnsubscribedUnasked(event) : 0;
  return {
    asked: coming + notComing + noReply,
    coming,
    notComing,
    noReply,
    notAsked: Math.max(0, notAsked - notAskedUnsubscribed),
    notAskedUnsubscribed,
    remindable,
    released,
    releaseOnDecline: event.attendanceCheckReleaseOnDecline,
    lastSent: last
      ? {
          at: last.createdAt.toISOString(),
          byName: last.actor?.name?.trim() || null,
          recipientCount: typeof metadata?.recipientCount === "number" ? metadata.recipientCount : null,
        }
      : null,
  };
}

/**
 * How many not-yet-asked confirmed guests opted out of this event's emails.
 * Skips loading the guests when the organisation has no opt-out that could
 * apply, which is the usual case.
 */
async function countUnsubscribedUnasked(event: { id: string; organisationId: string }): Promise<number> {
  const any = await prisma.emailPreference.findFirst({
    where: { organisationId: event.organisationId, category: "event_messages", OR: [{ eventId: null }, { eventId: event.id }] },
    select: { id: true },
  });
  if (!any) return 0;
  const unasked = await prisma.rSVP.findMany({ where: unaskedWhere(event.id), select: { guestEmail: true, user: { select: { email: true } } } });
  const optedOut = await optedOutAmong(prisma, event.organisationId, event.id, unasked.map(recipientEmail));
  return unasked.filter((rsvp) => isOptedOut(optedOut, recipientEmail(rsvp))).length;
}

/** The confirmation step: how many guests a send would ask right now. Read-only. */
export async function previewAttendanceCheckSendForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ count: number; firstSend: boolean; eventStart: string; unsubscribed: number }>> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const parsed = attendanceCheckRefSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const context = await requireAttendanceContext(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!context.ok) return context;
  if (context.event.status === EventStatus.CANCELLED) return { ok: false, error: CANCELLED_ERROR };
  if (!attendanceCheckOpen(context.event.startDateTime)) return { ok: false, error: "This event has started, so guests can no longer be asked." };
  const [unasked, asked] = await Promise.all([
    prisma.rSVP.findMany({ where: unaskedWhere(context.event.id), select: { guestEmail: true, user: { select: { email: true } } } }),
    prisma.attendanceCheck.count({ where: { eventId: context.event.id } }),
  ]);
  const optedOut = await optedOutAmong(prisma, context.org.id, context.event.id, unasked.map(recipientEmail));
  const unsubscribed = unasked.filter((rsvp) => isOptedOut(optedOut, recipientEmail(rsvp))).length;
  return { ok: true, data: { count: unasked.length - unsubscribed, firstSend: asked === 0, eventStart: context.event.startDateTime.toISOString(), unsubscribed } };
}

function recipientEmail(rsvp: { guestEmail: string | null; user: { email: string | null } | null }): string | null {
  const email = (rsvp.user?.email ?? rsvp.guestEmail ?? "").trim();
  return email || null;
}

/*
 * Guests who opted out of this event's emails (docs/EMAIL_PREFERENCES.md) are
 * not asked or reminded: no AttendanceCheck row is made for them, so they are
 * never counted as asked or remindable. The confirmation step and the result
 * say how many were left out. The outbox worker still checks again at
 * delivery, for an opt-out made after queueing.
 */
async function optedOutAmong(client: Prisma.TransactionClient | typeof prisma, organisationId: string, eventId: string, addresses: Array<string | null>) {
  return optedOutAddresses(client, { organisationId, eventId, category: "event_messages", addresses: addresses.filter((address): address is string => Boolean(address)) });
}

function isOptedOut(optedOut: Set<string>, address: string | null): boolean {
  return Boolean(address) && optedOut.has(normaliseEmailAddress(address!));
}

const ALL_UNSUBSCRIBED_ERROR = "Everyone left to ask has unsubscribed from this event's emails.";

/**
 * Ask every CONFIRMED guest who has not been asked yet. Safe to repeat: the
 * Event row lock serialises concurrent sends and the unique `rsvpId` skips
 * anyone already asked, so a second click (or a second organiser) asks only
 * people confirmed since. Allowed until the event starts.
 */
export async function sendAttendanceChecksForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ queued: number; skipped: number }>> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const parsed = attendanceCheckRefSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isActionRateLimited("attendanceCheckSend", actorUserId)) {
    return { ok: false, error: "Too many attendance emails sent recently. Please wait before sending again." };
  }
  const context = await requireAttendanceContext(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!context.ok) return context;
  const eventId = context.event.id;

  let result: { queued: number; skipped: number; firstSend: boolean } | { error: string };
  try {
    result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
      // Re-read under the lock: the start time is the deadline.
      const locked = await tx.event.findUnique({ where: { id: eventId }, select: { startDateTime: true, status: true } });
      if (locked?.status === EventStatus.CANCELLED) return { error: CANCELLED_ERROR };
      if (!locked || !attendanceCheckOpen(locked.startDateTime)) return { error: "This event has started, so guests can no longer be asked." };
      const firstSend = (await tx.attendanceCheck.count({ where: { eventId } })) === 0;
      const rsvps = await tx.rSVP.findMany({
        where: unaskedWhere(eventId),
        select: { id: true, guestEmail: true, user: { select: { email: true } } },
        orderBy: { createdAt: "asc" },
      });
      const sentAt = new Date();
      const optedOut = await optedOutAmong(tx, context.org.id, eventId, rsvps.map(recipientEmail));
      let skipped = 0;
      const planned = rsvps.flatMap((rsvp) => {
        const to = recipientEmail(rsvp);
        if (!to) return [];
        if (isOptedOut(optedOut, to)) {
          skipped += 1;
          return [];
        }
        const token = generateAttendanceToken();
        return [{ rsvpId: rsvp.id, to, token }];
      });
      if (planned.length === 0) return { queued: 0, skipped, firstSend };
      // ON CONFLICT DO NOTHING: a registration is only ever asked once.
      await tx.attendanceCheck.createMany({
        data: planned.map((row) => ({ rsvpId: row.rsvpId, eventId, tokenHash: row.token.hash, sentAt })),
        skipDuplicates: true,
      });
      // Only rows this call inserted get an email (their digest is ours).
      const inserted = await tx.attendanceCheck.findMany({
        where: { tokenHash: { in: planned.map((row) => row.token.hash) } },
        select: { rsvpId: true },
      });
      const insertedIds = new Set(inserted.map((row) => row.rsvpId));
      const payloads: AttendanceCheckPayload[] = planned
        .filter((row) => insertedIds.has(row.rsvpId))
        .map((row) => ({ to: row.to, rsvpId: row.rsvpId, token: row.token.raw }));
      await enqueueAttendanceChecks(tx, payloads);
      return { queued: payloads.length, skipped, firstSend };
    }, { timeout: 60_000 });
  } catch {
    console.error("[attendance check] queueing failed");
    return { ok: false, error: "Could not queue the emails. Please try again." };
  }
  if ("error" in result) return { ok: false, error: result.error };
  if (result.queued === 0) return { ok: false, error: result.skipped > 0 ? ALL_UNSUBSCRIBED_ERROR : "Every confirmed guest has already been asked." };

  startOutboxWorker();
  await recordAuditEvent({
    action: ATTENDANCE_AUDIT.sent,
    actorUserId,
    organisationId: context.org.id,
    targetType: "Event",
    targetId: eventId,
    metadata: { recipientCount: result.queued, firstSend: result.firstSend, skippedCount: result.skipped },
  });
  revalidatePath(`/dashboard/${context.org.slug}/event/${eventId}`);
  return { ok: true, data: { queued: result.queued, skipped: result.skipped } };
}

/**
 * Remind guests who have not replied, at most once per 12 hours each. The
 * link is rotated, so only the newest email's link works (an older queued
 * email is dropped at delivery). Allowed until the event starts.
 */
export async function remindAttendanceChecksForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ queued: number; skipped: number }>> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const parsed = attendanceCheckRefSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isActionRateLimited("attendanceCheckSend", actorUserId)) {
    return { ok: false, error: "Too many attendance emails sent recently. Please wait before sending again." };
  }
  const context = await requireAttendanceContext(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!context.ok) return context;
  const eventId = context.event.id;

  let result: { queued: number; skipped: number } | { error: string };
  try {
    result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
      const locked = await tx.event.findUnique({ where: { id: eventId }, select: { startDateTime: true, status: true } });
      if (locked?.status === EventStatus.CANCELLED) return { error: CANCELLED_ERROR };
      if (!locked || !attendanceCheckOpen(locked.startDateTime)) return { error: "This event has started, so guests can no longer be reminded." };
      const now = new Date();
      const due = await tx.attendanceCheck.findMany({
        where: remindableWhere(eventId, now),
        select: { id: true, rsvpId: true, rsvp: { select: { guestEmail: true, user: { select: { email: true } } } } },
      });
      const optedOut = await optedOutAmong(tx, context.org.id, eventId, due.map((check) => recipientEmail(check.rsvp)));
      let skipped = 0;
      const planned = due.flatMap((check) => {
        const to = recipientEmail(check.rsvp);
        if (to && isOptedOut(optedOut, to)) {
          skipped += 1;
          return [];
        }
        return to ? [{ id: check.id, rsvpId: check.rsvpId, to, token: generateAttendanceToken() }] : [];
      });
      if (planned.length === 0) return { queued: 0, skipped };
      const threshold = new Date(now.getTime() - ATTENDANCE_REMINDER_INTERVAL_MS);
      // One statement rotates every due link; the guard re-checks "no reply, still due".
      const rotated = await tx.$queryRaw<Array<{ rsvpId: string }>>`
        UPDATE "AttendanceCheck" AS a
        SET "tokenHash" = v."hash", "sentAt" = ${sqlUtcTimestamp(now)}, "updatedAt" = ${sqlUtcTimestamp(now)}
        FROM unnest(${planned.map((row) => row.id)}::text[], ${planned.map((row) => row.token.hash)}::text[]) AS v("id", "hash")
        WHERE a."id" = v."id" AND a."response" IS NULL AND a."sentAt" <= ${sqlUtcTimestamp(threshold)}
        RETURNING a."rsvpId"`;
      const rotatedIds = new Set(rotated.map((row) => row.rsvpId));
      const payloads: AttendanceCheckPayload[] = planned
        .filter((row) => rotatedIds.has(row.rsvpId))
        .map((row) => ({ to: row.to, rsvpId: row.rsvpId, token: row.token.raw, reminder: true }));
      await enqueueAttendanceChecks(tx, payloads);
      return { queued: payloads.length, skipped };
    }, { timeout: 60_000 });
  } catch {
    console.error("[attendance check] reminder queueing failed");
    return { ok: false, error: "Could not queue the reminders. Please try again." };
  }
  if ("error" in result) return { ok: false, error: result.error };
  if (result.queued === 0) return { ok: false, error: result.skipped > 0 ? "Everyone due a reminder has unsubscribed from this event's emails." : "No one is due a reminder. Each guest can be reminded once every 12 hours." };

  startOutboxWorker();
  await recordAuditEvent({
    action: ATTENDANCE_AUDIT.reminded,
    actorUserId,
    organisationId: context.org.id,
    targetType: "Event",
    targetId: eventId,
    metadata: { recipientCount: result.queued, skippedCount: result.skipped },
  });
  revalidatePath(`/dashboard/${context.org.slug}/event/${eventId}`);
  return { ok: true, data: { queued: result.queued, skipped: result.skipped } };
}

/** The release-on-decline switch: sending access plus registration management (a No then cancels the registration). */
export async function setAttendanceReleaseOnDeclineForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ releaseOnDecline: boolean }>> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const parsed = attendanceCheckSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isActionRateLimited("attendanceCheckSettings", actorUserId)) return { ok: false, error: "Too many changes. Please wait a moment and try again." };
  const context = await requireAttendanceContext(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!context.ok) return context;
  if (!(await mayReleasePlaces(actorUserId, context))) return { ok: false, error: RELEASE_PERMISSION_ERROR };
  const releaseOnDecline = parsed.data.releaseOnDecline;
  if (context.event.attendanceCheckReleaseOnDecline !== releaseOnDecline) {
    await prisma.event.update({ where: { id: context.event.id }, data: { attendanceCheckReleaseOnDecline: releaseOnDecline } });
    await recordAuditEvent({
      action: ATTENDANCE_AUDIT.settings,
      actorUserId,
      organisationId: context.org.id,
      targetType: "Event",
      targetId: context.event.id,
      metadata: { releaseOnDecline },
    });
    revalidatePath(`/dashboard/${context.org.slug}/event/${context.event.id}`);
  }
  return { ok: true, data: { releaseOnDecline } };
}

/**
 * One guest's link, to share by hand (Guests · People). No email is queued.
 * Only the digest is stored, so a link can't be shown twice: this always
 * issues a new one. A guest not yet asked is asked now (a later send skips
 * them); for a guest already asked the new link replaces the old one, which
 * stops working, and a queued email with it is dropped at delivery. Needs
 * sending access plus registration management, because the link can release
 * the guest's place (now, or once the switch is turned on), and is allowed
 * until the event starts.
 */
export async function issueAttendanceLinkForUser(actorUserId: string | null, input: unknown): Promise<ActionResult<{ path: string; replaced: boolean }>> {
  if (!actorUserId) return { ok: false, error: "You must be signed in." };
  const parsed = attendanceLinkSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  if (await isActionRateLimited("attendanceCheckLink", actorUserId)) return { ok: false, error: "Too many links created recently. Please wait a few minutes and try again." };
  const context = await requireAttendanceContext(actorUserId, parsed.data.organisationSlug, parsed.data.eventId);
  if (!context.ok) return context;
  if (!(await mayReleasePlaces(actorUserId, context))) return { ok: false, error: RELEASE_PERMISSION_ERROR };
  const eventId = context.event.id;
  const rsvpId = parsed.data.rsvpId;

  let result: { token: string; replaced: boolean } | { error: string };
  try {
    result = await prisma.$transaction(async (tx) => {
      // The send's lock: a concurrent send can't also ask this guest.
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
      const locked = await tx.event.findUnique({ where: { id: eventId }, select: { startDateTime: true, status: true } });
      if (locked?.status === EventStatus.CANCELLED) return { error: CANCELLED_ERROR };
      if (!locked || !attendanceCheckOpen(locked.startDateTime)) return { error: "This event has started, so guests can no longer be asked." };
      const rsvp = await tx.rSVP.findFirst({ where: { id: rsvpId, eventId }, select: { status: true, eventId: true, isCrew: true, sponsorId: true, speakerId: true, attendanceCheck: { select: { id: true } } } });
      if (!rsvp) return { error: "Guest not found." };
      if (!isAttendanceCheckRecipient(rsvp)) return { error: "Only confirmed guests can be asked to confirm attendance." };
      const token = generateAttendanceToken();
      const sentAt = new Date();
      if (rsvp.attendanceCheck) {
        await tx.attendanceCheck.update({ where: { id: rsvp.attendanceCheck.id }, data: { tokenHash: token.hash, sentAt } });
      } else {
        await tx.attendanceCheck.create({ data: { rsvpId, eventId, tokenHash: token.hash, sentAt } });
      }
      return { token: token.raw, replaced: rsvp.attendanceCheck != null };
    });
  } catch {
    console.error("[attendance check] link creation failed");
    return { ok: false, error: "Could not create the link. Please try again." };
  }
  if ("error" in result) return { ok: false, error: result.error };

  await recordAuditEvent({
    action: ATTENDANCE_AUDIT.linkShared,
    actorUserId,
    organisationId: context.org.id,
    targetType: "Event",
    targetId: eventId,
    metadata: { rsvpId, replaced: result.replaced },
  });
  revalidatePath(`/dashboard/${context.org.slug}/event/${eventId}`);
  return { ok: true, data: { path: attendancePath(result.token), replaced: result.replaced } };
}

/* ---------- The guest's side: /attend/{token} ---------- */

export type AttendanceFormView = {
  eventTitle: string;
  organisationName: string;
  startDateTime: string;
  endDateTime: string;
  timezone: string;
  location: string;
  isOnline: boolean;
  accentColor: string | null;
  attendeeName: string;
  attendeeEmail: string;
  teamName: string | null;
  response: AttendanceResponseValue | null;
  respondedAt: string | null;
  note: string;
  releaseOnDecline: boolean;
  closed: AttendanceReplyClosed | null;
  /** Children registered with this parent (still registered): a release on "No" releases theirs too. */
  children: string[];
};

/**
 * The form's view for a raw link token, or null for a malformed, rotated or
 * unknown token (the page answers a real 404). Only this registration's own
 * name, email and answer; never other attendees, the ticket token, or
 * check-in state.
 */
export async function resolveAttendanceCheckByToken(rawToken: string, now: Date = new Date()): Promise<AttendanceFormView | null> {
  if (!isAttendanceTokenShape(rawToken)) return null;
  const check = await prisma.attendanceCheck.findUnique({
    where: { tokenHash: hashAttendanceToken(rawToken) },
    select: {
      response: true,
      respondedAt: true,
      note: true,
      rsvp: { select: { status: true, eventId: true, guestName: true, guestEmail: true, user: { select: { name: true, email: true } }, team: { select: { name: true } }, childRsvps: { where: { status: { not: RsvpStatus.REJECTED } }, select: { guestName: true }, orderBy: { attendeeKey: "asc" } } } },
      event: {
        select: {
          title: true,
          status: true,
          startDateTime: true,
          endDateTime: true,
          timezone: true,
          location: true,
          isOnline: true,
          attendanceCheckReleaseOnDecline: true,
          organisation: { select: { name: true } },
          page: { select: { accentColor: true } },
        },
      },
    },
  });
  if (!check || check.rsvp.eventId == null) return null;
  const email = check.rsvp.user?.email ?? check.rsvp.guestEmail ?? "";
  return {
    eventTitle: check.event.title,
    organisationName: check.event.organisation.name,
    startDateTime: check.event.startDateTime.toISOString(),
    endDateTime: check.event.endDateTime.toISOString(),
    timezone: check.event.timezone,
    location: check.event.location,
    isOnline: check.event.isOnline,
    accentColor: check.event.page?.accentColor ?? null,
    attendeeName: check.rsvp.user?.name?.trim() || check.rsvp.guestName?.trim() || email.split("@")[0] || "Guest",
    attendeeEmail: email,
    teamName: check.rsvp.team?.name ?? null,
    response: check.response,
    respondedAt: check.respondedAt?.toISOString() ?? null,
    note: check.note ?? "",
    releaseOnDecline: check.event.attendanceCheckReleaseOnDecline,
    closed: attendanceReplyClosedReason({ rsvpStatus: check.rsvp.status, eventStart: check.event.startDateTime, eventStatus: check.event.status, now }),
    children: check.rsvp.childRsvps.map((child) => child.guestName?.trim() || "Your child"),
  };
}

export type AttendanceReplyResult = { response: AttendanceResponseValue; released: boolean; releaseFailed?: string };

/**
 * Record the guest's answer. The token is the only credential (a bearer
 * capability, rate limited per link and per address). "No" with release on
 * cancels the registration through the self-cancel core, so capacity, the
 * waitlist and team rules (leader handover, team units) apply exactly as when
 * the guest cancels from their ticket. A released place cannot be taken back
 * from this page.
 */
export async function respondToAttendanceCheck(input: unknown): Promise<ActionResult<AttendanceReplyResult>> {
  const parsed = attendanceReplySchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue?.path[0] === "note" ? issue.message : "Choose Yes or No." };
  }
  const { token, response, note } = parsed.data;
  if (await isActionRateLimited("attendanceCheckReply", token)) return { ok: false, error: "Too many attempts. Please wait a minute and try again." };

  const check = await prisma.attendanceCheck.findUnique({
    where: { tokenHash: hashAttendanceToken(token) },
    select: {
      id: true,
      eventId: true,
      rsvp: { select: { id: true, status: true, eventId: true, userId: true, checkInToken: true } },
      event: { select: { startDateTime: true, status: true, organisationId: true, attendanceCheckReleaseOnDecline: true } },
    },
  });
  if (!check || check.rsvp.eventId == null) return { ok: false, error: "This link is no longer valid." };
  const closed = attendanceReplyClosedReason({ rsvpStatus: check.rsvp.status, eventStart: check.event.startDateTime, eventStatus: check.event.status });
  if (closed === "cancelled") return { ok: false, error: "This event has been cancelled, so answers are closed." };
  if (closed === "started") return { ok: false, error: "The event has started, so answers are closed." };
  if (closed === "notConfirmed") return { ok: false, error: "Your registration is no longer confirmed, so there is nothing to answer." };

  const now = new Date();
  const updated = await prisma.attendanceCheck.updateMany({
    // The token must still be current (a reminder may have rotated it meanwhile).
    where: { id: check.id, tokenHash: hashAttendanceToken(token) },
    data: { response, respondedAt: now, note: note || null },
  });
  if (updated.count !== 1) return { ok: false, error: "This link is no longer valid." };

  if (response !== "NOT_ATTENDING" || !check.event.attendanceCheckReleaseOnDecline) {
    return { ok: true, data: { response, released: false } };
  }

  // Release: the guest's own cancellation, authorised by this link.
  // No revalidation: it would re-render this page, now a 404, over the
  // "Your place has been released" result (see cancelRsvpForUser).
  // The family goes together: the form told the parent their children's places are released too.
  const cancelled = await cancelRsvpForUser(check.rsvp.userId, { checkInToken: check.rsvp.checkInToken, withChildren: true }, { revalidate: false, historyReason: "attendance-decline" });
  if (!cancelled.ok) {
    // The answer is recorded; the place stays (for example, already checked in).
    return { ok: true, data: { response, released: false, releaseFailed: cancelled.error } };
  }
  await recordAuditEvent({
    action: ATTENDANCE_AUDIT.released,
    actorUserId: check.rsvp.userId,
    organisationId: check.event.organisationId,
    targetType: "Event",
    targetId: check.eventId,
    metadata: { rsvpId: check.rsvp.id },
  });
  return { ok: true, data: { response, released: true } };
}
