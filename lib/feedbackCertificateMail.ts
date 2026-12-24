import "server-only";

import { Prisma, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sendFeedbackCertificateEmail } from "@/lib/email";
import { feedbackCertificateClaimPath, signFeedbackCertificateClaim } from "@/lib/feedbackCertificateClaim";

/*
 * Outbox kind "feedback-certificate": after certificate feedback sent with only
 * an e-mail address that matches an eligible registration, the registration's
 * own address gets a link to claim the certificate. The payload holds ids
 * only; the signed link is made at send time, so no capability sits in the
 * queue.
 */

export const FEEDBACK_CERTIFICATE_OUTBOX_KIND = "feedback-certificate";

export type FeedbackCertificateMailPayload = { to: string; responseId: string; rsvpId: string };

type OutboxClient = Pick<Prisma.TransactionClient, "outboxMessage" | "rSVP">;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A certificate needs a confirmed registration and, when the organiser asks, a check-in. */
export function isCertificateEligible(rsvp: { status: RsvpStatus; checkedInAt: Date | null }, form: { certificateRequiresCheckIn: boolean }) {
  return rsvp.status === RsvpStatus.CONFIRMED && (!form.certificateRequiresCheckIn || rsvp.checkedInAt !== null);
}

/**
 * Records the registration's organisation (OutboxMessage.organisationId) like
 * every other organisation mail, so a certificate link takes its turn between
 * organisations (in the tier of mail caused by a public form). Without one it
 * would share the group of messages that have no organisation.
 */
export async function enqueueFeedbackCertificateMail(client: OutboxClient, payload: FeedbackCertificateMailPayload) {
  const rsvp = await client.rSVP.findUnique({
    where: { id: payload.rsvpId },
    select: { event: { select: { organisationId: true } }, eventInstance: { select: { series: { select: { organisationId: true } } } } },
  });
  const organisationId = rsvp?.event?.organisationId ?? rsvp?.eventInstance?.series.organisationId ?? null;
  return client.outboxMessage.create({ data: { kind: FEEDBACK_CERTIFICATE_OUTBOX_KIND, payload: payload as Prisma.InputJsonValue, organisationId } });
}

export function asFeedbackCertificateMailPayload(value: Prisma.JsonValue): FeedbackCertificateMailPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (typeof payload.to !== "string" || payload.to.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.to)) return null;
  if (typeof payload.responseId !== "string" || !ID.test(payload.responseId) || typeof payload.rsvpId !== "string" || !ID.test(payload.rsvpId)) return null;
  return { to: payload.to, responseId: payload.responseId, rsvpId: payload.rsvpId };
}

/**
 * Send one queued certificate link. "invalid" is a malformed payload (a
 * permanent failure); "drop" means the link would no longer work (the response
 * was claimed or removed, or the registration is no longer eligible), so the
 * message is deleted without sending.
 */
export async function deliverFeedbackCertificateMail(value: Prisma.JsonValue, messageId: string, organisationId?: string | null): Promise<"invalid" | "drop" | "sent"> {
  const payload = asFeedbackCertificateMailPayload(value);
  if (!payload) return "invalid";
  const [response, rsvp] = await Promise.all([
    prisma.eventFeedbackResponse.findUnique({
      where: { id: payload.responseId },
      select: { rsvpId: true, certificateToken: true, form: { select: { eventId: true, certificateEnabled: true, certificateRequiresCheckIn: true, event: { select: { title: true, slug: true, organisation: { select: { slug: true } } } } } } },
    }),
    prisma.rSVP.findUnique({
      where: { id: payload.rsvpId },
      select: { eventId: true, status: true, checkedInAt: true, guestName: true, user: { select: { name: true } } },
    }),
  ]);
  if (!response || response.rsvpId || response.certificateToken || !response.form.certificateEnabled || !rsvp || rsvp.eventId !== response.form.eventId || !isCertificateEligible(rsvp, response.form)) return "drop";
  const event = response.form.event;
  const claim = signFeedbackCertificateClaim({ responseId: payload.responseId, rsvpId: payload.rsvpId });
  await sendFeedbackCertificateEmail({
    to: payload.to,
    eventTitle: event.title,
    claimPath: feedbackCertificateClaimPath(event.organisation.slug, event.slug, claim),
    recipientName: rsvp.user?.name?.trim() || rsvp.guestName?.trim() || undefined,
    messageId,
    organisationId,
  });
  return "sent";
}
